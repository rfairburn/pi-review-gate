import assert from "node:assert/strict";
import test from "node:test";
import { effectiveReviewEvidenceSettings, normalizeConfig } from "../src/config";
import { rewriteTaskPaths, type WaveWorkerTask } from "../src/execution/wave-worker";
import { newTask } from "../src/execution/task-state";
import { evidenceMethodLabel, evidenceMethodNotice, TOOL_ONLY_HISTORY_NOTICE } from "../src/review-evidence";
import {
  captureWorkerReviewEvidencePolicy,
  normalizeWorkerReviewEvidencePolicy,
} from "../src/execution/review-evidence-policy";

const legacyTask: WaveWorkerTask = {
  title: "example",
  instructions: "edit files",
  acceptanceCriteria: ["tests pass"],
};

test("human evidence method names are distinct from unchanged machine IDs and preserve coverage warnings", () => {
  assert.equal(evidenceMethodLabel(false), "Tools + workspace changes");
  assert.equal(evidenceMethodLabel(true), "Tools only");
  assert.equal(evidenceMethodNotice("snapshot"), "Review evidence method: Tools + workspace changes.");
  for (const method of ["tool-only", "tool-only-fallback"] as const) {
    const notice = evidenceMethodNotice(method);
    assert.ok(notice.startsWith(`WARNING: Review evidence method: Tools only${method === "tool-only-fallback" ? " (snapshot-failure fallback)" : ""}.`));
    assert.match(notice, /missing observations are not proof of no effects/);
    assert.match(notice, /NOT certification of an exact workspace snapshot/);
    assert.match(notice, /Unobserved external edits are outside this review/);
    assert.equal(notice.includes("CURRENT tool evidence was preserved, not reset"), method === "tool-only-fallback");
    assert.doesNotMatch(notice, /tool-only|Review evidence method: (On|Off|snapshot)/);
  }
  assert.match(TOOL_ONLY_HISTORY_NOTICE, /Earlier work used Tools only: no pre-work snapshot covers that interval/);
  assert.match(TOOL_ONLY_HISTORY_NOTICE, /Tools \+ workspace changes snapshot baseline covers subsequent work only/);
  assert.match(TOOL_ONLY_HISTORY_NOTICE, /earlier actions and claims are not exact-snapshot certification/);
});

test("#491 absent snapshot-failure fallback resolves On; an explicit Off stays Off without rewriting saved fields", () => {
  for (const raw of [{}, { review: {} }, { review: { evidence: {} } }, { review: { evidence: { primaryToolOnly: false } } }]) {
    const config = normalizeConfig(raw);
    assert.equal(effectiveReviewEvidenceSettings(config).snapshotFailureFallback, true, JSON.stringify(raw));
    assert.equal(config.review?.evidence?.snapshotFailureFallback, undefined, "the default is derived, never materialized");
  }
  const raw = { review: { evidence: { snapshotFailureFallback: false } } };
  const off = normalizeConfig(raw);
  assert.equal(effectiveReviewEvidenceSettings(off).snapshotFailureFallback, false);
  assert.deepEqual(off.review?.evidence, { snapshotFailureFallback: false });
  assert.deepEqual(raw, { review: { evidence: { snapshotFailureFallback: false } } }, "the saved record is untouched");
  assert.equal(effectiveReviewEvidenceSettings(normalizeConfig({ review: { evidence: { snapshotFailureFallback: true } } })).snapshotFailureFallback, true);
});

test("worker evidence policy uses canonical settings and remains scoped to its task kind", () => {
  const defaults = effectiveReviewEvidenceSettings(normalizeConfig({}));
  assert.deepEqual(captureWorkerReviewEvidencePolicy(defaults, "execute"), {
    toolOnly: false,
    snapshotFailureFallback: true,
    scope: "worktree",
  });
  assert.deepEqual(captureWorkerReviewEvidencePolicy(defaults, "inplace"), {
    toolOnly: false,
    snapshotFailureFallback: true,
    scope: "inplace",
  });
  assert.deepEqual(captureWorkerReviewEvidencePolicy(defaults, "research"), {
    toolOnly: false,
    snapshotFailureFallback: false,
    scope: "worktree",
  });

  const config = normalizeConfig({
    review: {
      evidence: {
        primaryToolOnly: true,
        worktreeToolOnly: true,
        inplaceToolOnly: false,
        snapshotFailureFallback: true,
      },
    },
  });
  const settings = effectiveReviewEvidenceSettings(config);
  assert.deepEqual(captureWorkerReviewEvidencePolicy(settings, "execute"), {
    toolOnly: true,
    snapshotFailureFallback: true,
    scope: "worktree",
  });
  assert.deepEqual(captureWorkerReviewEvidencePolicy(settings, "inplace"), {
    toolOnly: false,
    snapshotFailureFallback: true,
    scope: "inplace",
  });
  assert.deepEqual(captureWorkerReviewEvidencePolicy(settings, "research"), {
    toolOnly: false,
    snapshotFailureFallback: false,
    scope: "worktree",
  });
});

test("legacy task policies default off and persisted choices survive task-path rewriting", () => {
  const legacy = newTask(legacyTask);
  assert.deepEqual(legacy.definition.reviewEvidencePolicy, {
    toolOnly: false,
    snapshotFailureFallback: false,
    scope: "worktree",
  });

  const admitted = newTask({
    ...legacyTask,
    reviewEvidencePolicy: { toolOnly: true, snapshotFailureFallback: true, scope: "worktree" },
  });
  const rewritten = rewriteTaskPaths(admitted.definition, "/repo", "/worker/repo");
  assert.deepEqual(rewritten.reviewEvidencePolicy, {
    toolOnly: true,
    snapshotFailureFallback: true,
    scope: "worktree",
  });
  assert.deepEqual(normalizeWorkerReviewEvidencePolicy(undefined), {
    toolOnly: false,
    snapshotFailureFallback: false,
    scope: "worktree",
  });
  assert.deepEqual(normalizeWorkerReviewEvidencePolicy({ toolOnly: true, snapshotFailureFallback: false }, "inplace"), {
    toolOnly: true,
    snapshotFailureFallback: false,
    scope: "inplace",
  });
  assert.throws(() => normalizeWorkerReviewEvidencePolicy({ toolOnly: "yes", snapshotFailureFallback: true }), /invalid/);
  assert.throws(() => normalizeWorkerReviewEvidencePolicy({ toolOnly: true, snapshotFailureFallback: false, scope: "inplace" }, "worktree"), /invalid/);
});

test("#465 evidence warnings use only the local warning-level UI notice, never model-facing transports", async () => {
  const { sendPrimaryEvidenceWarning } = await import("../src/activation/primary-evidence");
  const calls: unknown[][] = [];
  const modelFacing = {
    sendMessage: (...args: unknown[]) => calls.push(["sendMessage", ...args]),
    sendSystemMessage: (...args: unknown[]) => calls.push(["sendSystemMessage", ...args]),
    sendUserMessage: (...args: unknown[]) => calls.push(["sendUserMessage", ...args]),
  };
  await sendPrimaryEvidenceWarning({ ...modelFacing, ui: { notify: (...args: unknown[]) => calls.push(["ui.notify", ...args]) } }, "WARNING: local");
  assert.deepEqual(calls, [["ui.notify", "WARNING: local", "warning"]]);
  calls.length = 0;
  // Without a UI target there is no system-message fallback into model context.
  await sendPrimaryEvidenceWarning(modelFacing, "WARNING: headless");
  assert.deepEqual(calls, []);
});

test("#491 mandatory review-disabled warnings reject missing local transports without model-facing fallback", async () => {
  const { sendPrimaryEvidenceWarning } = await import("../src/activation/primary-evidence");
  const calls: unknown[][] = [];
  const modelOnly = {
    sendMessage: (...args: unknown[]) => calls.push(["sendMessage", ...args]),
    sendSystemMessage: (...args: unknown[]) => calls.push(["sendSystemMessage", ...args]),
    sendUserMessage: (...args: unknown[]) => calls.push(["sendUserMessage", ...args]),
  };
  for (const target of [undefined, {}, modelOnly]) {
    await assert.rejects(
      sendPrimaryEvidenceWarning(target, "WARNING: Review disabled", true),
      /mandatory local warning transport unavailable/,
    );
  }
  assert.equal(calls.length, 0, "never falls back to a model-facing channel");
  // Non-required warnings keep their existing silent no-op without a transport.
  await sendPrimaryEvidenceWarning(modelOnly, "WARNING: optional", false);
  await sendPrimaryEvidenceWarning(undefined, "WARNING: optional");
  assert.equal(calls.length, 0);
  await sendPrimaryEvidenceWarning({ ui: { notify: (...args: unknown[]) => calls.push(["ui.notify", ...args]) } }, "WARNING: Review disabled", true);
  assert.deepEqual(calls, [["ui.notify", "WARNING: Review disabled", "warning"]]);
});

test("#465 known read-only observations are not reviewable Primary tool work; mutation-capable ones are", async () => {
  const { isReviewableToolObservation } = await import("../src/review-evidence");
  const event = (toolName: string, extra: Partial<{ candidatePaths: string[]; riskSignals: string[] }> = {}) => ({
    sequence: 1, phase: "tool_call" as const, toolName, summary: "", candidatePaths: [], riskSignals: [], ...extra,
  });
  for (const name of ["read", "Grep", "find", "ls", "GitRead", "WebFetch", "bash", "custom_extension_tool"]) {
    assert.equal(isReviewableToolObservation(event(name)), false, name);
    assert.equal(isReviewableToolObservation(event(name, { riskSignals: ["tool_result_error"] })), false, `${name} error`);
  }
  for (const name of ["write", "edit", "ApplyPatch"]) {
    assert.equal(isReviewableToolObservation(event(name)), true, name);
  }
  assert.equal(isReviewableToolObservation(event("read", { candidatePaths: ["x"] })), true);
  assert.equal(isReviewableToolObservation(event("read", { riskSignals: ["apply_patch_mutation"] })), true);
});

test("#1211 an interrupted Pi write cannot borrow a later result in the same exchange", async () => {
  const { createEvidenceState } = await import("../src/evidence");
  const { closePrimaryOperationBoundary, unansweredMutations } = await import("../src/review-evidence");
  const evidence = createEvidenceState();
  const edge = { toolName: "write", summary: "", exchangeSequence: 1, candidatePaths: ["target"] };
  evidence.events.push({ ...edge, phase: "tool_call", sequence: 1, riskSignals: [] });
  closePrimaryOperationBoundary(evidence, 1);
  evidence.events.push({ ...edge, phase: "tool_result", sequence: 2, riskSignals: [] },
    { ...edge, phase: "tool_call", sequence: 3, riskSignals: [] },
    { ...edge, phase: "tool_result", sequence: 4, riskSignals: [] });
  closePrimaryOperationBoundary(evidence, 1);
  assert.deepEqual([...unansweredMutations(evidence.events)].map(call => call.sequence), [1]);
  assert.equal(evidence.reviewEvidenceNotes?.length, 1);
});

test("#465 session fallback acts as Tools only only while fallback is On and never alters configuration", async () => {
  const { primaryEvidencePolicy } = await import("../src/review-evidence");
  const on = normalizeConfig({ review: { evidence: { snapshotFailureFallback: true } } });
  const off = normalizeConfig({ review: { evidence: { snapshotFailureFallback: false } } });
  const session = { primarySnapshotFallback: true };
  assert.equal(primaryEvidencePolicy(on).toolOnly, false);
  assert.equal(primaryEvidencePolicy(on, {}).toolOnly, false);
  const latched = primaryEvidencePolicy(on, session);
  assert.equal(latched.toolOnly, true);
  assert.equal(latched.sessionFallback, true);
  assert.equal(effectiveReviewEvidenceSettings(on).primaryToolOnly, false, "configuration is unchanged");
  assert.equal(primaryEvidencePolicy(off, session).toolOnly, false, "fallback Off never acts as Tools only");
  assert.equal(primaryEvidencePolicy(off, session).snapshotFailureFallback, false);
  assert.equal(primaryEvidencePolicy(normalizeConfig({})).snapshotFailureFallback, true, "#491: absent is On");
});

test("#465 a disabled scheduled entry may keep an unresolvable worker pin; an enabled one still fails config load", () => {
  const entry = { name: "Nightly", cron: "* * * * *", kind: "execute", instructions: "run", workspace: "/tmp", workerResourceId: "gone" };
  const disabled = normalizeConfig({ scheduledTasks: { nightly: { ...entry, enabled: false } } });
  assert.equal(disabled.scheduledTasks?.nightly?.workerResourceId, "gone");
  assert.equal(disabled.scheduledTasks?.nightly?.enabled, false);
  assert.throws(() => normalizeConfig({ scheduledTasks: { nightly: { ...entry, enabled: true } } }), /references unknown worker resource gone/);
});
