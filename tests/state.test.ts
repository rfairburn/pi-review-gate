import assert from "node:assert/strict";
import test from "node:test";
import {
  armReviewResponseExchange,
  beginAgentRun,
  buildRequestContext,
  checkpointReviewWindow,
  clearReviewState,
  closeReviewWindow,
  continueCappedCorrection,
  createState,
  freezeReviewWindowConfig,
  getReviewerQuestionWindow,
  getCorrectionAttemptCount,
  hasUnresolvedReview,
  pendingCapSequence,
  markCappedFeedbackSent,
  ownedReviewCheckpointDescriptors,
  reconcileRestoredReviewWindows,
  reconcileWindowReviewerSelection,
  recordAcceptedReviewerQuestion,
  recordReviewerFeedback,
  recordReviewerFeedbackAndArmExchange,
  rememberUserRequest,
  setReviewWindowBaseline,
  setReviewWindowCheckpointBaseline,
  snapshotOfReviewBaseline,
  type ReviewBaseline,
} from "../src/state";
import { duplicateReviewerSelectionsFor, materializeReviewConfig, normalizeConfig, resolveReviewers, unresolvedReviewerSelectionsFor } from "../src/config";
import { reviewerSelectionDigest } from "../src/session-state";

test("rememberUserRequest appends guidance to the active review window without clearing evidence", () => {
  const state = createState();

  rememberUserRequest(state, "update sample-client-alpha release bits");
  const window = state.reviewWindow!;
  window.correctionCycles = 1;
  window.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "edit shared/docker.tf",
    candidatePaths: ["shared/docker.tf"],
    riskSignals: [],
  });

  rememberUserRequest(state, "the -geolite2 needs to go back for sample-client-beta");

  assert.equal(state.reviewWindow, window);
  assert.equal(window.requestHistory.at(-1)?.text, "the -geolite2 needs to go back for sample-client-beta");
  assert.equal(window.requestHistory.length, 2);
  assert.equal(window.requestHistory[0]?.phase, "initial");
  assert.equal(window.requestHistory[1]?.phase, "mid_run");
  assert.equal(window.correctionCycles, 1);
  assert.equal(window.evidence.events.length, 1);
});

test("normal user input at the correction cap stays in the unresolved review window", () => {
  const state = createState();
  rememberUserRequest(state, "original task");
  const window = state.reviewWindow!;
  window.lastCappedFollowUp = "Review found blocking issues.";
  window.correctionCycles = 3;
  window.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "old evidence",
    candidatePaths: ["old.ts"],
    riskSignals: [],
  });
  rememberUserRequest(state, "additional user guidance");

  assert.equal(state.reviewWindow, window);
  assert.equal(window.lastCappedFollowUp, "Review found blocking issues.");
  assert.deepEqual(window.requestHistory.map((item) => item.text), ["original task", "additional user guidance"]);
  assert.equal(window.correctionCycles, 3);
  assert.equal(window.evidence.events.length, 1);
});

test("closing a passed review window makes the next request start a fresh window", () => {
  const state = createState();
  rememberUserRequest(state, "first task");
  const first = state.reviewWindow!;
  first.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "old evidence",
    candidatePaths: ["old.ts"],
    riskSignals: [],
  });

  closeReviewWindow(state);
  rememberUserRequest(state, "second task");

  const second = state.reviewWindow!;
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.requestHistory.map((item) => item.text), ["second task"]);
  assert.equal(second.evidence.events.length, 0);
  assert.equal(second.baseline, undefined);
});

test("superseded retained bundles remain owned for application shutdown cleanup", () => {
  const state = createState();
  rememberUserRequest(state, "first task");
  state.reviewWindow!.bundleDir = "/tmp/pi-review-gate-owned-bundle";
  state.reviewWindow!.retainBundleAfterClose = true;

  closeReviewWindow(state, true);
  rememberUserRequest(state, "next task");

  assert.deepEqual([...state.ownedBundleDirs], ["/tmp/pi-review-gate-owned-bundle"]);
});

test("clearReviewState discards every review context and queued input", () => {
  const state = createState();
  rememberUserRequest(state, "old task");
  const oldWindow = state.reviewWindow!;
  oldWindow.lastCappedFollowUp = "old held feedback";
  oldWindow.correctionCycles = 2;
  oldWindow.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "old evidence",
    candidatePaths: ["old.ts"],
    riskSignals: [],
  });
  state.lastQuestionWindow = oldWindow;
  state.queuedUserInputsDuringReview.push("old queued input");
  state.pendingModelDeliveries.push({
    deliveryId: "queued-old-input",
    kind: "queued_user_input",
    channel: "follow_up",
    message: "old queued input",
    status: "queued",
    createdAt: new Date().toISOString(),
  });

  clearReviewState(state);

  assert.equal(state.reviewWindow, undefined);
  assert.equal(state.lastQuestionWindow, undefined);
  assert.deepEqual(state.queuedUserInputsDuringReview, []);
  assert.equal(state.pendingModelDeliveries[0]?.status, "cancelled");

  rememberUserRequest(state, "fresh task");
  const freshWindow = state.reviewWindow!;
  assert.notEqual(freshWindow.id, oldWindow.id);
  assert.deepEqual(freshWindow.requestHistory.map((item) => item.text), ["fresh task"]);
  assert.equal(freshWindow.baseline, undefined);
  assert.equal(freshWindow.evidence.events.length, 0);
  assert.equal(freshWindow.reviewHistory.length, 0);
  assert.equal(freshWindow.correctionCycles, 0);
});

test("a passed window remains available only until the next regular request", () => {
  const state = createState();
  rememberUserRequest(state, "first task");
  const passed = state.reviewWindow!;
  passed.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "passed-window evidence",
    candidatePaths: ["old.ts"],
    riskSignals: [],
  });

  closeReviewWindow(state, true);

  assert.equal(state.reviewWindow, undefined);
  assert.equal(getReviewerQuestionWindow(state), passed);

  rememberUserRequest(state, "second task");

  const fresh = state.reviewWindow!;
  assert.notEqual(fresh, passed);
  assert.equal(getReviewerQuestionWindow(state), fresh);
  assert.deepEqual(fresh.requestHistory.map((item) => item.text), ["second task"]);
  assert.equal(fresh.evidence.events.length, 0);
  assert.equal(state.lastQuestionWindow, undefined);
});

test("a no-change window can retain context for reviewer questions without remaining active", () => {
  const state = createState();
  rememberUserRequest(state, "inspect the project and propose a plan");
  const completed = state.reviewWindow!;
  completed.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "read",
    summary: "read planning context",
    candidatePaths: ["index.ts"],
    riskSignals: [],
  });

  closeReviewWindow(state, true);

  assert.equal(state.reviewWindow, undefined);
  assert.equal(getReviewerQuestionWindow(state), completed);
  assert.match(buildRequestContext(state, getReviewerQuestionWindow(state)), /inspect the project and propose a plan/);
});

test("buildRequestContext preserves user guidance and prior capped reviewer feedback", () => {
  const state = createState();
  rememberUserRequest(state, "update sample-client-alpha release bits");
  rememberUserRequest(state, "the -geolite2 needs to go back for sample-client-beta");
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "sent_at_cap",
    result: {
      reviewerId: "codex",
      verdict: "needs_changes",
      summary: "A guard is missing.",
      findings: [{
        severity: "blocking",
        file: "main.tf",
        line: 4,
        issue: "Missing guard.",
        recommendation: "Add it.",
      }],
    },
  });

  const context = buildRequestContext(state);

  assert.match(context, /Initial user request:\nupdate sample-client-alpha release bits/);
  assert.match(context, /Additional user guidance during the same review window:/);
  assert.match(context, /2\. the -geolite2 needs to go back for sample-client-beta/);
  assert.match(context, /complete feedback transmitted to the implementing model with correction deferred at the cap/);
  assert.match(context, /Historical prior review feedback/);
  assert.match(context, /Do not assume they remain unresolved/);
  assert.match(context, /A guard is missing/);

  markCappedFeedbackSent(state);
  assert.match(buildRequestContext(state), /feedback held at the correction cap, then sent for correction/);
});

test("buildRequestContext can focus correction prompts on only the latest prior review", () => {
  const state = createState();
  rememberUserRequest(state, "implement the authorized task");
  for (const [sequence, summary] of [[1, "old intermediate finding"], [2, "latest unresolved finding"]] as const) {
    recordReviewerFeedback(state, {
      reviewSequence: sequence,
      source: "automatic",
      disposition: "sent_for_correction",
      result: {
        reviewerId: "reviewer",
        verdict: "needs_changes",
        summary,
        findings: [],
      },
    });
  }

  const focused = buildRequestContext(state, state.reviewWindow, { priorFeedback: "latest" });
  assert.match(focused, /implement the authorized task/);
  assert.match(focused, /latest unresolved finding/);
  assert.doesNotMatch(focused, /old intermediate finding/);
});

test("beginAgentRun preserves the review-window baseline and evidence across continuations", () => {
  const state = createState();

  assert.equal(beginAgentRun(state), "new");
  setReviewWindowBaseline(state, {
    cwd: "/tmp/project",
    capturedAt: "2026-07-01T00:00:00.000Z",
    files: new Map(),
    omissions: [],
    omissionsTruncated: false,
  });
  state.reviewWindow!.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "edit before interrupt",
    candidatePaths: ["before.tf"],
    riskSignals: [],
  });

  assert.equal(beginAgentRun(state), "continuation");
  const preserved = snapshotOfReviewBaseline(state.reviewWindow!.baseline);
  assert.ok(preserved, "the review-window baseline must survive a continuation");
  assert.equal(preserved.files.size, 0);
  assert.equal(state.reviewWindow!.evidence.events.length, 1);
  assert.equal(state.reviewWindow!.evidence.events[0]?.summary, "edit before interrupt");
});

test("a review window keeps its original reviewer selection after live config changes", () => {
  const state = createState();
  beginAgentRun(state);
  const config = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });

  const frozen = freezeReviewWindowConfig(state, config);
  config.review = { activeReviewers: [{ source: "external", id: "two" }] };

  assert.deepEqual(frozen.review?.activeReviewers, [{ source: "external", id: "one" }]);
  assert.deepEqual(resolveReviewers(frozen).reviewers.map((reviewer) => reviewer.id), ["one"]);
  assert.equal(freezeReviewWindowConfig(state, config), frozen);
});

test("a review window materializes and freezes scoped pi reviewers", () => {
  const state = createState();
  beginAgentRun(state);
  const config = normalizeConfig({
    enabled: true,
    review: {
      activeReviewers: [{ source: "pi", model: "openai-codex/gpt-5.6-sol" }],
    },
  });

  const frozen = freezeReviewWindowConfig(state, config, ["openai-codex/gpt-5.6-sol"]);

  assert.equal(frozen.enabled, true);
  assert.deepEqual(frozen.review?.activeReviewers, [{ source: "pi", model: "openai-codex/gpt-5.6-sol" }]);
  const frozenReviewer = resolveReviewers(frozen).reviewers[0]!;
  assert.equal(frozenReviewer.adapter, "pi-model");
  assert.equal("model" in frozenReviewer ? frozenReviewer.model : undefined, "openai-codex/gpt-5.6-sol");
  assert.equal(freezeReviewWindowConfig(state, config, []), frozen);
});

test("historical review context shows internal model labels instead of encoded reviewer ids", () => {
  const state = createState();
  beginAgentRun(state);
  const frozen = freezeReviewWindowConfig(state, normalizeConfig({
    enabled: true,
    review: {
      activeReviewers: [{
        source: "pi",
        model: "ollama/deepseek-v4-flash:0731-cloud",
        thinkingLevel: "high",
      }],
    },
  }), ["ollama/deepseek-v4-flash:0731-cloud"]);
  const reviewer = resolveReviewers(frozen).reviewers[0]!;
  assert.ok(reviewer);
  // Production snapshots the running configuration's labels at record time;
  // the history entry then renders from that snapshot, never from whatever
  // configuration is current later.
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "sent_for_observation",
    result: {
      reviewerId: reviewer.id,
      verdict: "pass",
      summary: "No issue found.",
      findings: [],
    },
    displayLabels: { [reviewer.id]: "ollama/deepseek-v4-flash:0731-cloud (high)" },
  });

  const context = buildRequestContext(state);
  assert.match(context, /ollama\/deepseek-v4-flash:0731-cloud \(high\) \(pass\)/);
  assert.doesNotMatch(context, new RegExp(reviewer.id));
});

function reconciledWindowState() {
  const state = createState();
  beginAgentRun(state);
  setReviewWindowBaseline(state, {
    cwd: "/tmp/project",
    capturedAt: "2026-07-01T00:00:00.000Z",
    files: new Map(),
    omissions: [],
    omissionsTruncated: false,
  });
  state.reviewWindow!.evidence.events.push({
    sequence: 1,
    phase: "tool_call",
    toolName: "edit",
    summary: "preserved evidence",
    candidatePaths: ["index.ts"],
    riskSignals: [],
  });
  return state;
}

test("reconcileRestoredReviewWindows re-freezes restored windows onto the current configuration", () => {
  const state = reconciledWindowState();
  const configA = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  // Simulate a restored window whose frozen config was dropped by persistence.
  state.reviewWindow!.reviewConfig = undefined;

  const configB = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "two" }
    ] },
  });

  const reconciliation = reconcileRestoredReviewWindows(state, {
    reviewerSelectionDigest: reviewerSelectionDigest(configA),
  }, configB);

  assert.equal(reconciliation.windows, 1);
  assert.equal(reconciliation.reviewers, 1);
  assert.equal(reconciliation.configurationChanged, true);
  const reconciledConfig = state.reviewWindow!.reviewConfig as import("../src/config").ReviewGateConfig | undefined;
  assert.deepEqual(reconciledConfig?.review?.activeReviewers, [{ source: "external", id: "two" }]);
  // Preserved evidence survives reconciliation untouched.
  assert.equal(state.reviewWindow!.evidence.events.length, 1);
  assert.equal(state.reviewWindow!.evidence.events[0]?.summary, "preserved evidence");
});

test("reconcileRestoredReviewWindows reports no change when the reviewer selection is identical", () => {
  const state = reconciledWindowState();
  const configA = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  state.reviewWindow!.reviewConfig = undefined;

  // Only unrelated settings changed between save and restore.
  const configB = normalizeConfig({
enabled: true,
timeoutMs: 999999,
maxPatchBytes: 123456,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });

  const reconciliation = reconcileRestoredReviewWindows(state, {
    reviewerSelectionDigest: reviewerSelectionDigest(configA),
  }, configB);

  assert.equal(reconciliation.configurationChanged, false);
});

test("reconcileWindowReviewerSelection swaps only the reviewer selection of a frozen window", () => {
  const state = reconciledWindowState();
  const configA = normalizeConfig({
enabled: true,
reviewerTimeoutMs: 555,
maxPatchBytes: 100,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  freezeReviewWindowConfig(state, configA);
  const frozenA = state.reviewWindow!.reviewConfig!;

  // A later in-session settings change selects a different reviewer.
  const configB = normalizeConfig({
enabled: true,
reviewerTimeoutMs: 777,
maxPatchBytes: 200,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "two" }
    ] },
  });

  assert.equal(reconcileWindowReviewerSelection(state.reviewWindow!, configB), true);
  const reconciled = state.reviewWindow!.reviewConfig!;
  assert.notEqual(reconciled, frozenA);
  // Only the reviewer selection (and enabled flag) is replaced.
  assert.deepEqual(reconciled.review?.activeReviewers, [{ source: "external", id: "two" }]);
  const reconciledReviewers = resolveReviewers(reconciled).reviewers;
  assert.equal(reconciledReviewers.length, 1);
  assert.equal(reconciledReviewers[0]?.id, "two");
  // Evidence-affecting frozen settings and captured state are preserved.
  assert.equal(reconciled.reviewerTimeoutMs, 555);
  assert.equal(reconciled.maxPatchBytes, 100);
  assert.equal(state.reviewWindow!.evidence.events.length, 1);
  // The previous frozen config object is never mutated: an invocation that
  // already started under it keeps the exact selection it began with.
  assert.deepEqual(frozenA.review?.activeReviewers, [{ source: "external", id: "one" }]);
});

test("reconcileWindowReviewerSelection recovers a zero-usable frozen window without reload", () => {
  const state = reconciledWindowState();
  // Frozen while the only selection was unresolvable: nothing usable to run.
  const staleConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "gone" }
    ] },
  });
  freezeReviewWindowConfig(state, staleConfig);
  assert.equal(resolveReviewers(state.reviewWindow!.reviewConfig!).reviewers.length, 0);

  // The settings are fixed in-session; the next review must be able to run.
  const fixedConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  assert.equal(reconcileWindowReviewerSelection(state.reviewWindow!, fixedConfig), true);
  assert.equal(resolveReviewers(state.reviewWindow!.reviewConfig!).reviewers.length, 1);

  // An unfrozen window needs no reconciliation.
  const fresh = createState();
  fresh.reviewWindow = {
    ...state.reviewWindow!,
    reviewConfig: undefined,
  };
  assert.equal(reconcileWindowReviewerSelection(fresh.reviewWindow!, fixedConfig), false);
});

test("unresolved reviewer selections travel with the frozen config object", () => {
  const state = reconciledWindowState();
  const staleConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" },
      { source: "external", id: "gone" }
    ] },
  });
  freezeReviewWindowConfig(state, staleConfig);
  const frozenStale = state.reviewWindow!.reviewConfig!;
  assert.deepEqual(unresolvedReviewerSelectionsFor(frozenStale), ["external:gone"]);

  // Reconciling replaces the window's config object; the old one still
  // reports its own unresolved selection, so an in-flight invocation under
  // it observes exactly what it started with.
  const fixedConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  assert.equal(reconcileWindowReviewerSelection(state.reviewWindow!, fixedConfig), true);
  assert.deepEqual(unresolvedReviewerSelectionsFor(frozenStale), ["external:gone"]);
  assert.deepEqual(unresolvedReviewerSelectionsFor(state.reviewWindow!.reviewConfig!), []);
});

test("duplicated and unresolved selections travel with the materialized config object", () => {
  const state = reconciledWindowState();
  const staleConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" },
      { source: "external", id: "one" },
      { source: "external", id: "gone" }
    ] },
  });
  const frozenStale = freezeReviewWindowConfig(state, staleConfig);
  assert.deepEqual(unresolvedReviewerSelectionsFor(frozenStale), ["external:gone"]);
  assert.deepEqual(duplicateReviewerSelectionsFor(frozenStale), ["external:one"]);

  // Materialization used outside review windows carries the same metadata.
  const materialized = materializeReviewConfig(staleConfig, []);
  assert.deepEqual(unresolvedReviewerSelectionsFor(materialized), ["external:gone"]);
  assert.deepEqual(duplicateReviewerSelectionsFor(materialized), ["external:one"]);

  // Reconciling replaces the window's config object; the old one keeps its
  // own selection metadata.
  const fixedConfig = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  assert.equal(reconcileWindowReviewerSelection(state.reviewWindow!, fixedConfig), true);
  assert.deepEqual(duplicateReviewerSelectionsFor(frozenStale), ["external:one"]);
  assert.deepEqual(duplicateReviewerSelectionsFor(state.reviewWindow!.reviewConfig!), []);
});

test("historical results without a saved identity render by raw reviewer id, not current labels", () => {
  const state = reconciledWindowState();
  // The window is frozen under a configuration where reviewer id "one" maps
  // to a codex-cli selection with model-b.
  const configB = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "codex-cli",
    args: [],
    review: {
      model: "model-b",
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  freezeReviewWindowConfig(state, configB);

  // A synthesized outcome that ran no reviewer configuration (an unavailable
  // selection recorded without a display label) must keep an honest missing
  // identity; superseded-format entries carry the same shape.
  recordReviewerFeedback(state, {
    result: { reviewerId: "one", verdict: "error", summary: "Reviewer selection one is not available in the current configuration and was not run.", findings: [], error: "reviewer_unavailable" },
    reviewerResults: [{ reviewerId: "one", verdict: "error", summary: "Reviewer selection one is not available in the current configuration and was not run.", findings: [], error: "reviewer_unavailable" }],
    source: "automatic",
    disposition: "sent_review_error",
  });

  const context = buildRequestContext(state);
  assert.match(context, /- one \(error\): Reviewer selection one is not available/);
  // The current configuration's label for the same id must not be invented.
  assert.doesNotMatch(context, /model-b/);
});

test("reconcileRestoredReviewWindows treats a missing selection digest as changed rather than assuming a match", () => {
  const state = reconciledWindowState();
  state.reviewWindow!.reviewConfig = undefined;

  // The store rejects restored state whose persisted windows lack a
  // selection digest before reconciliation runs, so this direct-call shape
  // only arises in tests; the comparison must still fail closed (changed),
  // never assume the saved selection matches. The current settings select
  // "two".
  const configB = normalizeConfig({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  },
  "two": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "two" }
    ] },
  });

  // No reviewer-selection digest is available. The window still re-freezes
  // onto the current configuration, and the missing digest fails closed as
  // changed rather than being assumed to match.
  const reconciliation = reconcileRestoredReviewWindows(state, {}, configB);

  assert.equal(reconciliation.windows, 1);
  assert.equal(reconciliation.reviewers, 1);
  assert.equal(reconciliation.configurationChanged, true);
  const reconciledConfig = state.reviewWindow!.reviewConfig as import("../src/config").ReviewGateConfig | undefined;
  assert.deepEqual(reconciledConfig?.review?.activeReviewers, [{ source: "external", id: "two" }]);
});

test("recordReviewerFeedback snapshots reviewer display labels for history attribution", () => {
  const state = reconciledWindowState();
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "sent_for_observation",
    result: { reviewerId: "one", verdict: "pass", summary: "ok", findings: [] },
    reviewerResults: [
      { reviewerId: "one", verdict: "pass", summary: "ok", findings: [] },
      { reviewerId: "gone", verdict: "error", summary: "not available", findings: [], error: "reviewer_unavailable" },
    ],
    displayLabels: { one: "Alpha (cli)" },
  });

  const recorded = state.reviewWindow!.reviewHistory[0]?.reviewerResults;
  assert.equal(recorded?.[0]?.displayLabel, "Alpha (cli)");
  // Unknown selections keep an honest missing label rather than an invented one.
  assert.equal(recorded?.[1]?.displayLabel, undefined);

  // A later configuration rename must not re-label the completed history.
  const context = buildRequestContext(state);
  assert.match(context, /Alpha \(cli\) \(pass\)/);
  assert.doesNotMatch(context, /one \(pass\)/);
});

test("recordReviewerFeedback prefers an already-stamped display label", () => {
  const state = reconciledWindowState();
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "sent_for_observation",
    result: { reviewerId: "one", verdict: "pass", summary: "ok", findings: [], displayLabel: "Original label" },
    displayLabels: { one: "Renamed label" },
  });

  assert.equal(state.reviewWindow!.reviewHistory[0]?.reviewerResults[0]?.displayLabel, "Original label");
});

test("an accepted answer after a passed review seeds the next review window evidence", () => {
  const state = createState();
  rememberUserRequest(state, "first task");
  const passed = state.reviewWindow!;
  closeReviewWindow(state, true);

  recordAcceptedReviewerQuestion(state, passed, {
    question: "show the exact fix",
    acceptedAnswer: "Apply:\n\n```diff\n-old\n+new\n```",
  });

  assert.equal(passed.evidence.acceptedReviewerQuestions.length, 1);
  assert.equal(state.pendingAcceptedReviewerQuestions.length, 1);

  beginAgentRun(state);

  assert.notEqual(state.reviewWindow, passed);
  assert.equal(state.reviewWindow!.evidence.acceptedReviewerQuestions.length, 1);
  assert.match(
    state.reviewWindow!.evidence.acceptedReviewerQuestions[0]?.acceptedAnswer ?? "",
    /```diff/,
  );
  assert.equal(state.pendingAcceptedReviewerQuestions.length, 0);
});

test("correction attempt count survives correction-cap budget resets", () => {
  const state = createState();
  rememberUserRequest(state, "fix it");
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "sent_for_correction",
    result: {
      reviewerId: "codex",
      verdict: "needs_changes",
      summary: "first correction",
      findings: [],
    },
  });
  recordReviewerFeedback(state, {
    source: "automatic",
    disposition: "held_then_sent",
    result: {
      reviewerId: "codex",
      verdict: "needs_changes",
      summary: "continued correction",
      findings: [],
    },
  });
  state.reviewWindow!.correctionCycles = 0;

  assert.equal(getCorrectionAttemptCount(state.reviewWindow), 2);
});

// ── Typed review baselines (issue #193 slice A) ─────────────────────────────
//
// Baselines are discriminated: a window holds either a completed workspace
// snapshot or a Git checkpoint descriptor. Snapshot inputs wrap at the state
// boundary; consumers that require a snapshot narrow explicitly and fail
// closed on the Git variant instead of comparing against a synthetic one.

test("#1211 checkpoint advance cannot move the first user boundary past the user's generator", () => {
  for (const priorRead of [false, true]) {
    const state = createState();
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const active = window.activeExchange!;
    active.causedByReviewVerdict = "pass";
    if (priorRead) active.discoveryActivity = true;
    rememberUserRequest(state, "delegate then run the generator");
    const first = active.interruptedPassNextSequence;
    assert.equal(first, priorRead ? window.evidence.nextSequence : undefined);
    checkpointReviewWindow(state, typedTestSnapshot);
    window.evidence.events.push({ sequence: window.evidence.nextSequence++, exchangeSequence: active.sequence,
      phase: "tool_call", toolName: "bash", summary: "generator", candidatePaths: [], riskSignals: [] });
    rememberUserRequest(state, "chat");
    assert.equal(active.interruptedPassNextSequence, first);
  }
});

const typedTestSnapshot = {
  cwd: "/tmp/project",
  capturedAt: "2026-08-19T00:00:00.000Z",
  files: new Map<string, import("../src/capture").FileSnapshot>([["a.txt", {
    relativePath: "a.txt",
    absolutePath: "/tmp/project/a.txt",
    exists: true,
    size: 4,
    mtimeMs: 0,
    sha256: null,
    isBinary: false,
    content: "one\n",
  }]]),
  omissions: [],
  omissionsTruncated: false,
};

const typedTestDescriptor: import("../src/git-checkpoint").GitCheckpointDescriptor = {
  format: "prg-git-checkpoint-descriptor/v1",
  windowId: "win-typed",
  armId: "arm-0001",
  gitDir: "/tmp/project/.git",
  base: "a".repeat(40),
  ref: "refs/pi-review-gate/checkpoints/win-typed/base",
  objectFormat: "sha1" as const,
  digest: "b".repeat(64),
};

test("setReviewWindowBaseline wraps the snapshot and shares it with an unbaselined active exchange", () => {
  const state = createState();
  beginAgentRun(state);
  setReviewWindowBaseline(state, typedTestSnapshot);

  assert.equal(state.reviewWindow!.baseline?.kind, "snapshot");
  assert.strictEqual(snapshotOfReviewBaseline(state.reviewWindow!.baseline), typedTestSnapshot);
  // The active exchange was unbaselined: it receives the same snapshot.
  assert.strictEqual(snapshotOfReviewBaseline(state.reviewWindow!.activeExchange?.baseline), typedTestSnapshot);

  // A second call must not replace an existing baseline.
  const other = { ...typedTestSnapshot, capturedAt: "2026-08-19T00:01:00.000Z" };
  setReviewWindowBaseline(state, other);
  assert.strictEqual(snapshotOfReviewBaseline(state.reviewWindow!.baseline), typedTestSnapshot);
});

test("snapshotOfReviewBaseline narrows snapshots and fails closed on Git baselines", () => {
  assert.equal(snapshotOfReviewBaseline(undefined), undefined);

  const state = createState();
  beginAgentRun(state);
  setReviewWindowBaseline(state, typedTestSnapshot);
  assert.strictEqual(snapshotOfReviewBaseline(state.reviewWindow!.baseline), typedTestSnapshot);

  state.reviewWindow!.baseline = { kind: "git", descriptor: typedTestDescriptor, cwd: "/tmp/project", capturedAt: "2026-08-19T00:00:00.000Z" };
  assert.throws(
    () => snapshotOfReviewBaseline(state.reviewWindow!.baseline),
    /Git checkpoint baseline.*refusing to fall back to a synthetic snapshot/,
  );
});

test("unified descriptor ownership includes window and exchange without releasing on state mutation", () => {
  const state = createState();
  beginAgentRun(state);
  const descriptor = { kind: "raw" as const, format: "prg-parent-raw/v2" as const, sessionId: "state-session",
    root: "/tmp/project", windowId: "win-owned", owner: "a".repeat(32), digest: "b".repeat(64) };
  const baseline = { kind: "checkpoint" as const, descriptor, cwd: "/tmp/project", capturedAt: "now" };
  setReviewWindowCheckpointBaseline(state, baseline);
  assert.strictEqual(state.reviewWindow!.baseline, state.reviewWindow!.activeExchange!.baseline);
  // Same descriptor, different insertion order and capture timestamp: one owner.
  state.reviewWindow!.activeExchange!.baseline = { ...baseline, capturedAt: "later", descriptor: {
    digest: descriptor.digest, owner: descriptor.owner, windowId: descriptor.windowId,
    root: descriptor.root, sessionId: descriptor.sessionId, format: descriptor.format, kind: descriptor.kind,
  } };
  assert.deepEqual(ownedReviewCheckpointDescriptors(state), [{ cwd: "/tmp/project", descriptor: state.reviewWindow!.activeExchange!.baseline.descriptor }]);
  closeReviewWindow(state, true);
  assert.equal(ownedReviewCheckpointDescriptors(state).length, 1);
  rememberUserRequest(state, "new task");
  assert.deepEqual(ownedReviewCheckpointDescriptors(state), []);
});

test("snapshot-input mutation helpers refuse to layer over a Git baseline", () => {
  const state = createState();
  beginAgentRun(state);
  state.reviewWindow!.baseline = { kind: "git", descriptor: typedTestDescriptor, cwd: "/tmp/project", capturedAt: "2026-08-19T00:00:00.000Z" };

  assert.throws(
    () => setReviewWindowBaseline(state, typedTestSnapshot),
    /setReviewWindowBaseline.*refusing to mix baseline kinds/,
  );
  assert.throws(
    () => checkpointReviewWindow(state, typedTestSnapshot),
    /checkpointReviewWindow.*refusing to mix baseline kinds/,
  );

  // The guard also covers a Git baseline held only by the active exchange.
  const state2 = createState();
  beginAgentRun(state2);
  state2.reviewWindow!.activeExchange!.baseline = { kind: "git", descriptor: typedTestDescriptor, cwd: "/tmp/project", capturedAt: "2026-08-19T00:00:00.000Z" };
  assert.throws(
    () => armReviewResponseExchange(state2, typedTestSnapshot),
    /armReviewResponseExchange.*refusing to mix baseline kinds/,
  );
});

const toolBaseline = (capturedAt: string): ReviewBaseline => ({ kind: "tool", cwd: "/tmp/project", capturedAt });

/** A window whose latest review was deferred at a cap of two correction cycles. */
function cappedState() {
  const state = createState();
  rememberUserRequest(state, "implement the authorized task");
  beginAgentRun(state);
  const window = state.reviewWindow!;
  window.baseline = toolBaseline("window");
  freezeReviewWindowConfig(state, normalizeConfig({ maxCorrectionCycles: 2 }));
  const retained = toolBaseline("reviewed");
  recordReviewerFeedbackAndArmExchange(state, {
    source: "automatic",
    disposition: "sent_at_cap",
    reviewedBaseline: retained,
    result: { reviewerId: "reviewer", verdict: "needs_changes", summary: "A guard is missing.", findings: [] },
  });
  window.correctionCycles = 2;
  window.lastCappedFollowUp = "capped feedback";
  assert.equal(window.activeExchange!.reviewResponseMode, "deferred");
  return { state, window, retained };
}

test("continueCappedCorrection resumes on the retained basis with the frozen budget, once", () => {
  const { state, window, retained } = cappedState();
  const exchange = window.activeExchange;
  const live = normalizeConfig({ maxCorrectionCycles: 7 });

  const continued = continueCappedCorrection(state, live);

  assert.equal(continued?.followUp, "capped feedback");
  assert.equal(continued?.notice, "review gate: continuing review; correction budget reset to 2");
  assert.equal(continued?.feedback, window.reviewHistory.at(-1));
  assert.equal(continued?.feedback?.disposition, "held_then_sent");
  assert.equal(window.lastCappedFollowUp, undefined);
  assert.equal(window.correctionCycles, 0);
  assert.equal(window.activeExchange, exchange);
  assert.equal(exchange!.baseline, retained);
  assert.equal(exchange!.reviewResponseMode, "correction");

  window.correctionCycles = 1;
  assert.equal(continueCappedCorrection(state, live), undefined);
  assert.equal(window.correctionCycles, 1, "a consumed cap never renews the budget again");
});

test("continueCappedCorrection rebases the active exchange onto a supplied response basis", () => {
  const { state, window } = cappedState();
  const windowBasis = window.baseline;
  const response = toolBaseline("response");

  assert.ok(continueCappedCorrection(state, normalizeConfig({}), response));

  assert.equal(window.activeExchange!.baseline, response);
  assert.equal(window.activeExchange!.reviewResponseMode, "correction");
  assert.equal(window.baseline, windowBasis, "the window keeps its original basis");
});

test("continueCappedCorrection changes nothing without capped feedback", () => {
  const empty = createState();
  assert.equal(continueCappedCorrection(empty, normalizeConfig({})), undefined);
  assert.equal(empty.reviewWindow, undefined, "no window is opened");

  // A repeated-no-progress deferral is also sent_at_cap, but holds no marker.
  const { state, window } = cappedState();
  window.lastCappedFollowUp = undefined;
  const before = structuredClone(window);
  assert.equal(continueCappedCorrection(state, normalizeConfig({}), toolBaseline("response")), undefined);
  assert.deepEqual(window, before);
});

for (const source of ["automatic", "manual"] as const) {
  test(`#1212 ${source} reviewer errors preserve the capped correction and its findings`, () => {
    const { state, window, retained } = cappedState();
    const sequence = pendingCapSequence(window);
    assert.equal(sequence, window.reviewHistory[0]!.sequence);
    for (let attempt = 0; attempt < 2; attempt++) {
      recordReviewerFeedbackAndArmExchange(state, {
        source, disposition: "sent_review_error", reviewedBaseline: retained,
        result: { reviewerId: "reviewer", verdict: "error", summary: "Reviewer failed", findings: [] },
      });
      assert.equal(pendingCapSequence(window), sequence);
      assert.equal(window.correctionCycles, 2);
      assert.ok(hasUnresolvedReview(window));
    }
    const response = source === "manual" ? toolBaseline("command") : undefined;
    const resumed = continueCappedCorrection(state, normalizeConfig({}), response);
    assert.equal(resumed?.feedback?.sequence, sequence);
    assert.equal(pendingCapSequence(window), undefined);
    assert.equal(window.correctionCycles, 0);
    assert.equal(window.activeExchange?.reviewResponseMode, "correction");
    assert.equal(window.activeExchange?.causedByReviewSequence, sequence);
    assert.equal(window.activeExchange?.baseline, response ?? retained);
    assert.equal(window.reviewHistory.at(-1)?.disposition, "sent_review_error");
    const request = buildRequestContext(state, window, { priorFeedback: "latest" });
    assert.match(request, /A guard is missing/);
    assert.match(request, /Reviewer failed/);
  });
}

test("a manual pass supersedes the old cap before the pass response settles", () => {
  const { state, window, retained } = cappedState();
  recordReviewerFeedbackAndArmExchange(state, {
    source: "manual", disposition: "sent_for_observation", reviewedBaseline: retained,
    result: { reviewerId: "reviewer", verdict: "pass", summary: "Fixed", findings: [] },
  });
  assert.equal(continueCappedCorrection(state, normalizeConfig({})), undefined);
  assert.equal(window.correctionCycles, 2);
  assert.equal(window.reviewHistory[0]?.disposition, "sent_at_cap");
});

test("continueCappedCorrection restores the capped authorization when arming fails", () => {
  const { state, window } = cappedState();
  const before = structuredClone(window);

  assert.throws(
    () => continueCappedCorrection(state, normalizeConfig({}), { kind: "snapshot", snapshot: typedTestSnapshot }),
    /armReviewResponseExchange.*refusing to mix baseline kinds/,
  );
  assert.deepEqual(window, before);

  assert.ok(continueCappedCorrection(state, normalizeConfig({}), toolBaseline("retry")), "a retry can still continue");
});
