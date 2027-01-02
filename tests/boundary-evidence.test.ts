import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_CONFIG, effectiveReviewEvidenceSettings, type ReviewEvidenceConfig, type ReviewGateConfig } from "../src/config";
import { latchPrimarySnapshotFallback, toolReviewBaseline } from "../src/review-evidence";
import { NativeReviewTrace } from "../src/session-host/native-review-application-events";
import {
  NativeReviewEvidenceBasis,
  type ReviewDisabledReason,
  type SavedEvidenceBasis,
  type ScopeProof,
} from "../src/session-host/native-review-evidence-basis";
import type { NativeReviewVerdict } from "../src/session-host/native-review-hook-protocol";
import { NativeReviewHookTransaction, type NativeReviewCaptureScope } from "../src/session-host/native-review-hook-transaction";
import { NativeReviewObservations } from "../src/session-host/native-review-observations";
import {
  beginAgentRun,
  closeReviewWindow,
  createState,
  setReviewWindowCheckpointBaseline,
  snapshotReviewBaseline,
  type ReviewBaseline,
  type ReviewWindow,
} from "../src/state";

const ALLOW: NativeReviewVerdict = { action: "allow" };
const CHECKPOINT = { kind: "checkpoint", cwd: "workspace", capturedAt: "2026-01-01T00:00:00.000Z" } as ReviewBaseline;
const SNAPSHOT = snapshotReviewBaseline({} as Parameters<typeof snapshotReviewBaseline>[0]);

function settings(evidence: ReviewEvidenceConfig = {}): ReviewGateConfig {
  return { ...DEFAULT_CONFIG, review: { ...DEFAULT_CONFIG.review, evidence } };
}
// The transaction converts rejected work to an allow verdict. Observe the
// original promise too, so assertions in the callback still fail the test.
async function runChecked(tx: NativeReviewHookTransaction, work: () => Promise<NativeReviewVerdict>): Promise<void> {
  let result: Promise<NativeReviewVerdict> | undefined;
  await tx.run(Promise.resolve(), () => {
    result = work();
    return result;
  }).settled;
  assert.ok(result, "the transaction ran the test callback");
  await result;
}

const WORKSPACE = settings();
const TOOLS = settings({ primaryToolOnly: true });
const FALLBACK_OFF = settings({ snapshotFailureFallback: false });

/** A conversation's basis over real review state and observations, with hooks
 * admitted through the transaction that alone may publish what they stage. */
function conversation() {
  const state = createState();
  const observations = new NativeReviewObservations();
  const basis = new NativeReviewEvidenceBasis({
    latched: () => state.primarySnapshotFallback === true,
    latch: () => { latchPrimarySnapshotFallback(state); },
  });
  const open = (): ReviewWindow => {
    beginAgentRun(state);
    return state.reviewWindow!;
  };
  const arm = (fallback: boolean): void => setReviewWindowCheckpointBaseline(state, toolReviewBaseline("workspace", fallback));
  const admit = (event: "UserPromptSubmit" | "Stop", turnId: string, scope: NativeReviewCaptureScope) => {
    const relay = new AbortController();
    const tx = new NativeReviewHookTransaction({
      event, relay: relay.signal, scope, cut: observations.cut(event, turnId), conflicts: undefined, deadlineMs: 0,
      trace: new NativeReviewTrace({ backend: "codex" }, { backend: "codex", event, sessionId: "session", turnId }),
      conversation: {
        observations,
        disposed: () => false,
        closed: () => false,
        currentWindow: () => state.reviewWindow,
        identityLost: () => false,
        intervalOpened: () => undefined,
        disableUnarmedWindow: () => basis.disable(state.reviewWindow, "aborted"),
        steeredStop: () => undefined,
        owes: () => false,
        oweFailure: () => undefined,
        takeUnreadableSettingsNotice: () => undefined,
        deliver: (_signal, verdict) => verdict,
        feedbackStore: () => undefined,
        released: () => undefined,
      },
    });
    return { tx, relay };
  };
  /** One scoped prompt whose snapshot failed with the fallback On. `during` runs
   * after everything is staged, and before the transaction decides. */
  const failedCapture = async (turnId: string, scope: NativeReviewCaptureScope,
    during: (hook: ReturnType<typeof admit>) => void = () => undefined): Promise<ReviewWindow> => {
    const window = open();
    const hook = admit("UserPromptSubmit", turnId, scope);
    await runChecked(hook.tx, async () => {
      const plan = basis.planArm(window, WORKSPACE, true);
      if (plan.publication) hook.tx.stageCapturePolicy(plan.publication);
      hook.tx.stageFallbackArm({ window, commit: () => {
        arm(true);
        basis.commitFallback(scope === "provisional", hook.tx.cut.turnId);
      } });
      assert.equal(basis.snapshot(window).structured, false, "staging publishes nothing");
      during(hook);
      return ALLOW;
    });
    return window;
  };
  const latched = (): boolean => state.primarySnapshotFallback === true;
  return { state, observations, basis, open, arm, admit, failedCapture, latched };
}

/** A window that is not this conversation's current one. */
const otherWindow = (): ReviewWindow => conversation().open();

const stop = (matched: boolean, exact: boolean, turnId: string | undefined) => ({ matched, turnId, exact: () => exact });

test("an arm plan follows its scope, the configured method, the fallback setting and the session latch", () => {
  for (const scoped of [true, false]) {
    for (const primaryToolOnly of [true, false]) {
      for (const snapshotFailureFallback of [true, false]) {
        for (const latched of [true, false]) {
          const c = conversation();
          c.state.primarySnapshotFallback = latched;
          const window = c.open();
          const before = c.basis.snapshot(window);
          const plan = c.basis.planArm(window, settings({ primaryToolOnly, snapshotFailureFallback }), scoped);
          const label = JSON.stringify({ scoped, primaryToolOnly, snapshotFailureFallback, latched });
          // Only a scoped route acts on the session's fallback, and never with it Off.
          const sessionFallback = scoped && latched && !primaryToolOnly && snapshotFailureFallback;
          assert.deepEqual(plan.policy, {
            toolOnly: primaryToolOnly || sessionFallback, snapshotFailureFallback, sessionFallback: sessionFallback || undefined,
          }, label);
          assert.equal(plan.structured, scoped, label);
          assert.equal(plan.disabled, undefined, label);
          assert.deepEqual(c.basis.snapshot(window), before, `${label}: planning changes nothing`);

          assert.equal(plan.publication !== undefined, scoped, label);
          plan.publication?.commit();
          assert.equal(c.basis.snapshot(window).structured, scoped, label);
          // The automatic fallback never becomes the configured method.
          assert.equal(c.basis.toolOnly(window), scoped && primaryToolOnly, label);
          assert.equal(c.latched(), latched, label);
        }
      }
    }
  }
});

test("a published policy keeps its window under later settings and scopes, but not the next window", () => {
  const c = conversation();
  const window = c.open();
  c.basis.planArm(window, FALLBACK_OFF, true).publication!.commit();
  for (const scoped of [true, false]) {
    const plan = c.basis.planArm(window, TOOLS, scoped);
    assert.equal(plan.publication, undefined);
    assert.equal(plan.structured, true);
    assert.deepEqual([plan.policy.toolOnly, plan.policy.snapshotFailureFallback], [false, false]);
  }
  const next = otherWindow();
  const plan = c.basis.planArm(next, TOOLS, true);
  assert.equal(plan.policy.toolOnly, true);
  assert.equal(plan.publication?.window, next);
  assert.equal(c.basis.planArm(next, TOOLS, false).structured, false);
  assert.equal(c.basis.planArm(undefined, TOOLS, true).publication, undefined);
});

test("a window is disabled once, for its first reason, until it closes", () => {
  const c = conversation();
  const window = c.open();
  c.basis.disable(undefined, "aborted");
  assert.equal(c.basis.planArm(window, WORKSPACE, false).disabled, undefined);
  c.basis.disable(window, "capture");
  c.basis.disable(window, "aborted");
  assert.equal(c.basis.isDisabled(window), true);
  assert.equal(c.basis.planArm(window, TOOLS, true).disabled, "capture");

  const next = otherWindow();
  assert.equal(c.basis.isDisabled(next), false);
  assert.equal(c.basis.planArm(next, WORKSPACE, true).disabled, undefined);
  assert.equal(c.basis.snapshot(next).disabled, undefined);

  c.basis.closeWindow();
  assert.equal(c.basis.isDisabled(window), false);
  // An armed window keeps its baseline for every later prompt.
  c.arm(false);
  c.basis.disable(window, "aborted");
  assert.equal(c.basis.isDisabled(window), false);
});

test("a provisional fallback waits for its own Stop before it becomes the session's basis", async () => {
  const c = conversation();
  const window = await c.failedCapture("T1", "provisional");
  assert.equal(window.baseline?.kind === "tool" && window.baseline.fallback, true);
  assert.deepEqual(c.basis.snapshot(window), { structured: true, toolOnly: false, provisional: "T1", disabled: undefined });
  assert.equal(c.latched(), false);

  const opened = c.basis.openStop(window, true);
  assert.equal(opened.ownership(stop(false, true, "T2")), "foreign");
  assert.equal(opened.ownership(stop(false, true, undefined)), "foreign");
  assert.equal(opened.ownership(stop(false, false, "T2")), "unproved");
  assert.equal(opened.ownership(stop(false, true, "T1")), "unproved", "the right turn without its boundary spends nothing");
  // A matched Stop needs no second proof of its scope.
  assert.equal(opened.ownership({ matched: true, turnId: "T1", exact: () => assert.fail("asked again") }), "owned");

  const { tx } = c.admit("Stop", "T1", true);
  await runChecked(tx, async () => {
    const settlement = opened.settle({ baseline: window.baseline!, config: WORKSPACE, matched: true });
    assert.equal(settlement.fallbackLatch(() => true), undefined, "the run has not fallen back");
    latchPrimarySnapshotFallback(settlement.policy.session);
    const latch = settlement.fallbackLatch(() => true);
    assert.ok(latch);
    tx.stageFallbackLatch(latch);
    assert.equal(c.latched(), false, "a run latches only its private copy");
    assert.equal(c.basis.snapshot(window).provisional, "T1");
    return ALLOW;
  });
  assert.equal(c.latched(), true);
  assert.equal(c.basis.snapshot(window).provisional, undefined);
  assert.equal(c.basis.openStop(window, true).ownership(stop(false, true, "T2")), "owned");
});

test("a proved prompt's fallback latches the session and holds no provisional turn", async () => {
  const c = conversation();
  assert.equal(c.basis.sessionFallbackLatched(), false);
  const window = await c.failedCapture("T1", true);
  assert.equal(c.basis.sessionFallbackLatched(), true);
  assert.equal(c.basis.snapshot(window).provisional, undefined);
  assert.equal(c.basis.toolOnly(window), false);
  // The latch outlives the window, so the next one arms on tools at once.
  c.basis.closeWindow();
  assert.deepEqual(c.basis.planArm(otherWindow(), WORKSPACE, true).policy,
    { toolOnly: true, snapshotFailureFallback: true, sessionFallback: true });
});

test("a prompt cancelled while its fallback is staged freezes its policy and disables the window", async () => {
  const c = conversation();
  const window = await c.failedCapture("T1", "provisional", ({ relay }) => relay.abort(new Error("socket closed")));
  assert.equal(window.baseline, undefined);
  assert.deepEqual(c.basis.snapshot(window), { structured: true, toolOnly: false, provisional: undefined, disabled: "aborted" });
  assert.equal(c.latched(), false);
});

test("a scope revoked after staging publishes the policy and never the fallback", async () => {
  const c = conversation();
  let live = true;
  const window = await c.failedCapture("T1", { signal: new AbortController().signal, isLive: () => live }, () => { live = false; });
  assert.equal(window.baseline, undefined);
  assert.equal(c.basis.snapshot(window).structured, true);
  assert.equal(c.basis.snapshot(window).disabled, "aborted");
  assert.equal(c.latched(), false);
});

test("a superseded prompt or a replaced window publishes nothing", async () => {
  const superseded = conversation();
  const window = await superseded.failedCapture("T1", "provisional", () => superseded.observations.supersedePendingPrompt());
  assert.deepEqual(superseded.basis.snapshot(window),
    { structured: false, toolOnly: false, provisional: undefined, disabled: undefined });

  const replaced = conversation();
  await replaced.failedCapture("T1", "provisional", () => {
    closeReviewWindow(replaced.state);
    replaced.basis.closeWindow();
    replaced.open();
  });
  assert.deepEqual(replaced.basis.snapshot(replaced.state.reviewWindow!),
    { structured: false, toolOnly: false, provisional: undefined, disabled: undefined });
});

test("a Stop cancelled after its run latched leaves the session and the provisional turn alone", async () => {
  const c = conversation();
  const window = await c.failedCapture("T1", "provisional");
  for (const cancelled of ["before staging", "after staging"]) {
    const { tx, relay } = c.admit("Stop", "T1", true);
    await runChecked(tx, async () => {
      const settlement = c.basis.openStop(window, true).settle({ baseline: window.baseline!, config: WORKSPACE, matched: true });
      latchPrimarySnapshotFallback(settlement.policy.session);
      if (cancelled === "before staging") relay.abort();
      const latch = settlement.fallbackLatch(() => !tx.signal.aborted);
      assert.equal(latch === undefined, cancelled === "before staging");
      if (latch) tx.stageFallbackLatch(latch);
      relay.abort();
      return ALLOW;
    });
    assert.equal(c.latched(), false, cancelled);
    assert.equal(c.basis.snapshot(window).provisional, "T1", cancelled);
  }
});

test("only a structured, matched settlement asks whether its latch may publish, and asks before reading it", () => {
  const c = conversation();
  const window = c.open();
  const asked: string[] = [];
  const settle = (scoped: boolean, matched: boolean) =>
    c.basis.openStop(window, scoped).settle({ baseline: CHECKPOINT, config: WORKSPACE, matched });
  assert.equal(settle(false, true).fallbackLatch(() => { asked.push("unscoped"); return true; }), undefined);
  assert.equal(settle(true, false).fallbackLatch(() => { asked.push("unmatched"); return true; }), undefined);
  assert.equal(asked.length, 0);
  // Not latched yet, but the question itself can end the hook's ownership.
  const settlement = settle(true, true);
  assert.equal(settlement.fallbackLatch(() => { asked.push("matched"); return true; }), undefined);
  assert.deepEqual(asked, ["matched"]);
  latchPrimarySnapshotFallback(settlement.policy.session);
  assert.equal(settlement.fallbackLatch(() => false), undefined);
  assert.ok(settlement.fallbackLatch(() => true));
});

test("settlement mixes the frozen and current settings by the basis it has to assess", () => {
  const c = conversation();
  const window = c.open();
  c.basis.planArm(window, FALLBACK_OFF, true).publication!.commit();
  c.state.primarySnapshotFallback = true;
  const policy = (baseline: ReviewBaseline, config: ReviewGateConfig, matched = true) =>
    c.basis.openStop(window, true).settle({ baseline, config, matched }).policy;
  const method = ({ toolOnly, snapshotFailureFallback, sessionFallback }: ReturnType<typeof policy>) =>
    ({ toolOnly, snapshotFailureFallback, sessionFallback });

  // A checkpoint keeps its armed method, and takes the current fallback setting.
  assert.deepEqual(method(policy(CHECKPOINT, TOOLS)), { toolOnly: false, snapshotFailureFallback: true, sessionFallback: undefined });
  // Any other snapshot basis keeps both.
  assert.deepEqual(method(policy(SNAPSHOT, TOOLS)), { toolOnly: false, snapshotFailureFallback: false, sessionFallback: undefined });
  // A fallback tool basis answers for the frozen choice, an ordinary one for the current.
  assert.deepEqual(method(policy(toolReviewBaseline("workspace", true), TOOLS)),
    { toolOnly: false, snapshotFailureFallback: false, sessionFallback: undefined });
  assert.deepEqual(method(policy(toolReviewBaseline("workspace", false), WORKSPACE)),
    { toolOnly: true, snapshotFailureFallback: true, sessionFallback: true });

  // An unmatched checkpoint can latch nothing, so it is given no session to latch.
  assert.equal(policy(CHECKPOINT, WORKSPACE, false).session, undefined);
  const matched = policy(CHECKPOINT, WORKSPACE).session;
  assert.equal(matched?.primarySnapshotFallback, true);
  assert.notEqual(matched, c.state, "the run never holds the live session");

  // Without a scope or a published policy only the current settings count.
  c.basis.closeWindow();
  const unscoped = c.basis.openStop(window, false);
  assert.equal(unscoped.structured, false);
  assert.deepEqual(unscoped.settle({ baseline: toolReviewBaseline("workspace", true), config: FALLBACK_OFF, matched: false }).policy,
    { toolOnly: false, snapshotFailureFallback: false, scope: "primary" });
});

test("an opened Stop keeps the policy it started under when its window closes meanwhile", () => {
  const c = conversation();
  const window = c.open();
  c.basis.planArm(window, FALLBACK_OFF, true).publication!.commit();
  const opened = c.basis.openStop(window, false);
  assert.equal(opened.structured, true, "a published policy is structured without this Stop's own scope");
  c.basis.closeWindow();
  assert.equal(c.basis.openStop(window, false).structured, false);
  const settlement = opened.settle({ baseline: SNAPSHOT, config: WORKSPACE, matched: true });
  assert.equal(settlement.policy.snapshotFailureFallback, false);
  latchPrimarySnapshotFallback(settlement.policy.session);
  settlement.fallbackLatch(() => true)!();
  assert.equal(c.latched(), true);
});

test("a method change resets only towards Tools only, on both routes", async () => {
  for (const scoped of [true, false]) {
    const c = conversation();
    const window = c.open();
    if (scoped) c.basis.planArm(window, WORKSPACE, true).publication!.commit();
    c.basis.commitFallback(true, "T1");
    assert.equal(c.basis.publishMethod(window, effectiveReviewEvidenceSettings(WORKSPACE)), "retained");
    assert.equal(c.basis.snapshot(window).provisional, "T1");
    assert.equal(c.basis.publishMethod(window, effectiveReviewEvidenceSettings(TOOLS)), "reset");
    assert.deepEqual(c.basis.snapshot(window), { structured: scoped, toolOnly: true, provisional: undefined, disabled: undefined });
    assert.equal(c.basis.publishMethod(window, effectiveReviewEvidenceSettings(FALLBACK_OFF)), "retained");
    assert.equal(c.basis.toolOnly(window), false);
    // A published policy takes the whole new choice, not only its method.
    assert.equal(c.basis.planArm(window, WORKSPACE, scoped).policy.snapshotFailureFallback, !scoped);
  }
});

test("a prompt's observations open only on the basis it can prove", () => {
  const c = conversation();
  const window = c.open();
  const proofs: readonly ScopeProof[] = ["exact", "provisional", "unproved", "unscoped"];
  const admitted = (turnId: string | undefined, config = WORKSPACE) =>
    proofs.filter(proof => c.basis.admitsObservations(proof, turnId, config));
  assert.deepEqual(admitted("T1"), ["exact", "provisional", "unscoped"]);
  assert.deepEqual(admitted("T1", TOOLS), ["exact", "provisional"]);

  c.basis.commitFallback(true, "T1");
  assert.deepEqual(admitted("T1"), ["exact", "provisional", "unscoped"]);
  assert.deepEqual(admitted("T2"), []);
  assert.deepEqual(admitted(undefined), []);
  assert.deepEqual(["T1", "T2", undefined].map(turn => c.basis.replacesProvisional(turn)), [false, true, false]);

  c.basis.closeWindow();
  assert.equal(c.basis.replacesProvisional("T2"), false);
  // A policy published for any window ends the unscoped route, not just this one's.
  c.basis.planArm(otherWindow(), WORKSPACE, true).publication!.commit();
  assert.equal(c.basis.snapshot(window).structured, false);
  assert.deepEqual(admitted("T1"), ["exact", "provisional"]);
});

test("a saved basis survives a restart, and a staged policy is never saved", () => {
  const reasons: (ReviewDisabledReason | undefined)[] = [undefined, "tools_only", "capture", "aborted"];
  for (const structured of [true, false]) {
    for (const toolOnly of [true, false]) {
      for (const disabled of reasons) {
        for (const provisional of [undefined, "T1"]) {
          const c = conversation();
          const window = c.open();
          const saved: SavedEvidenceBasis = { structured, toolOnly, provisional, disabled };
          const json = JSON.stringify(saved);
          c.basis.restore(window, JSON.parse(json) as SavedEvidenceBasis);
          assert.equal(JSON.stringify(c.basis.snapshot(window)), json);
          assert.equal(c.basis.toolOnly(window), toolOnly);
          assert.equal(c.basis.isDisabled(window), disabled !== undefined);
          assert.equal(c.basis.openStop(window, false).structured, structured);
          assert.equal(c.latched(), false, "the session latch is never saved");

          const plan = c.basis.planArm(window, WORKSPACE, true);
          assert.equal(plan.publication === undefined, structured, "a restored policy still belongs to its window");
          assert.equal(JSON.stringify(c.basis.snapshot(window)), json);
        }
      }
    }
  }
});
