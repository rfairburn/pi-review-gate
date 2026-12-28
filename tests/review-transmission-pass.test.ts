// #1413: every host renders and records a finished review through the shared
// steps, and keeps its own guards and fallbacks around them.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { registerCommands } from "../src/commands";
import { buildReviewTransmission } from "../src/execution/wave-worker-lifecycle";
import * as review from "../src/review";
import type { ReviewRunOutput } from "../src/review";
import * as transmissionPass from "../src/review-transmission-pass";
import type { ReviewResult } from "../src/schema";
import { beginAgentRun, completeActiveExchange, createState, rememberUserRequest } from "../src/state";
import { fakeNeedsChangesConfig } from "./helpers";

const RESULTS: Record<ReviewResult["verdict"], ReviewResult> = {
  pass: { reviewerId: "gate", verdict: "pass", summary: "looks good", findings: [] },
  needs_changes: {
    reviewerId: "gate", verdict: "needs_changes", summary: "fix it",
    findings: [{ severity: "blocking", file: "index.ts", line: 1, issue: "missing guard", recommendation: "add it" }],
  },
  error: { reviewerId: "gate", verdict: "error", summary: "reviewer stopped", findings: [] },
};

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-transmission-pass-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function reviewNowFixture(t: TestContext, verdict: ReviewResult["verdict"], incomplete: Partial<ReviewRunOutput> = {}) {
  const dir = await scratch(t);
  const invocationDir = join(dir, "reviews", "0001");
  const state = createState();
  rememberUserRequest(state, "implement the change");
  const window = state.reviewWindow!;
  const baseline = { kind: "tool" as const, cwd: dir, capturedAt: new Date().toISOString() };
  window.baseline = baseline;
  window.correctionCycles = 2;
  const reviewedBaseline = { ...baseline };
  const counts = { released: 0, saved: 0 };
  const sent: string[] = [];
  const notices: string[] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  registerCommands({
    pi: {
      registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command.handler); },
      sendUserMessage(message: string) { sent.push(message); },
    },
    cwd: () => dir, config: fakeNeedsChangesConfig(), state,
    onStateChanged: async () => { counts.saved += 1; },
  });
  t.mock.method(review, "runReview", async (): Promise<ReviewRunOutput> => ({
    changed: true, changes: [], evidenceMethod: "tool-only",
    result: RESULTS[verdict], reviewerResults: [RESULTS[verdict]], reviewerDisplayLabels: { gate: "Gate model" },
    reviewSequence: 1, bundleDir: dir, invocationDir, reviewedBaseline,
    releaseReviewedBaseline: async () => { counts.released += 1; },
    ...incomplete,
  }));
  return {
    invocationDir, state, window, reviewedBaseline, counts, sent, notices,
    reviewNow: () => commands.get("review-now")!("", { notify(message: string) { notices.push(message); } }),
  };
}

for (const [verdict, disposition, action, cycles] of [
  ["pass", "sent_for_observation", "passed", 2],
  ["needs_changes", "sent_for_correction", "correction_required", 0],
  ["error", "sent_review_error", "review_error", 2],
] as const) {
  test(`/review-now records and sends its verdict once: ${verdict}`, async (t) => {
    const f = await reviewNowFixture(t, verdict);
    await f.reviewNow();

    assert.equal(f.window.reviewHistory.length, 1);
    const recorded = f.window.reviewHistory[0]!;
    assert.deepEqual([recorded.sequence, recorded.source, recorded.disposition, recorded.verdict], [1, "manual", disposition, verdict]);
    assert.equal(recorded.reviewerResults[0]?.displayLabel, "Gate model");
    assert.equal(f.window.activeExchange?.baseline, f.reviewedBaseline, "the response exchange owns the reviewed baseline");
    assert.equal(f.counts.released, 0);
    assert.equal(f.window.correctionCycles, cycles, "only recorded findings restart the correction budget");
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0], await readFile(join(f.invocationDir, "implementing-model-transmission.md"), "utf8"));
    const envelope = JSON.parse(await readFile(join(f.invocationDir, "implementing-model-transmission.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual([envelope.action, envelope.gateVerdict, envelope.evidenceMethod], [action, verdict, "tool-only"]);
  });
}

test("/review-now refuses an incomplete review pass, records nothing, and releases its baseline", async (t) => {
  for (const missing of ["reviewerResults", "bundleDir", "invocationDir", "reviewSequence"] as const) {
    await t.test(`without ${missing}`, async (t) => {
      const f = await reviewNowFixture(t, "needs_changes", { [missing]: undefined });
      await assert.rejects(f.reviewNow(), /cannot transmit an incomplete review pass/);
      assert.equal(f.window.reviewHistory.length, 0);
      assert.equal(f.window.activeExchange, undefined);
      assert.equal(f.window.correctionCycles, 2);
      assert.equal(f.counts.released, 1);
      assert.deepEqual(f.sent, []);
    });
  }
});

test("/review-now records nothing when its window or exchange changes while the message is rendered", async (t) => {
  for (const change of ["window", "exchange"] as const) {
    await t.test(change, async (t) => {
      const f = await reviewNowFixture(t, "needs_changes");
      const render = transmissionPass.renderReviewTransmissionMessage;
      t.mock.method(transmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof render>) => {
        const message = await render(...args);
        if (change === "window") {
          f.state.reviewWindow = undefined;
          rememberUserRequest(f.state, "a newer request");
        } else {
          beginAgentRun(f.state);
          completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
        }
        return message;
      });
      await f.reviewNow();
      assert.equal(f.window.reviewHistory.length, 0);
      assert.equal(f.state.reviewWindow?.reviewHistory.length, 0);
      assert.equal(f.window.correctionCycles, 2, "a stale verdict never restarts the correction budget");
      assert.equal(f.counts.released, 1);
      assert.deepEqual(f.sent, []);
      assert.match(f.notices.at(-1) ?? "", change === "window" ? /window that was cleared or replaced/ : /exchange was armed or completed by newer work/);
    });
  }
});

test("a worker without a review result gets the fallback message and no transmission files", async (t) => {
  const dir = await scratch(t);
  const message = await buildReviewTransmission({ changed: true, changes: [] }, join(dir, "invocations"), dir, 1, "correction_required");
  assert.equal(message, "Review feedback unavailable.");
  assert.deepEqual(await readdir(dir), []);
});

test("a worker renders from its own paths and sequence, and falls back to the gate result", async (t) => {
  const dir = await scratch(t);
  const invocationDir = join(dir, "invocations");
  const output: ReviewRunOutput = {
    changed: true, changes: [], result: RESULTS.needs_changes, reviewSequence: 9,
    evidenceMethod: "tool-only", evidenceCoverageNotice: "Coverage note.",
  };
  const message = await buildReviewTransmission(output, invocationDir, join(dir, "bundle"), 3, "correction_required");

  assert.equal(message, await readFile(join(invocationDir, "implementing-model-transmission.md"), "utf8"));
  assert.match(message, /Coverage note\./);
  assert.match(message, /missing guard/);
  assert.ok(message.includes(join(dir, "bundle")), "the worker's bundle folder is named");
  const envelope = JSON.parse(await readFile(join(invocationDir, "implementing-model-transmission.json"), "utf8")) as {
    reviewSequence: number; evidenceMethod: string; reviewerResults: Array<{ result: ReviewResult; findings: Array<{ id: string }> }>;
  };
  assert.equal(envelope.reviewSequence, 3);
  assert.equal(envelope.evidenceMethod, "tool-only");
  assert.deepEqual(envelope.reviewerResults.map((entry) => entry.result), [RESULTS.needs_changes]);
  assert.equal(envelope.reviewerResults[0]?.findings[0]?.id, "review-0003/gate/finding-0001");
  assert.equal(output.reviewSequence, 9, "the review output is not changed");
  assert.equal(output.reviewerResults, undefined);
});
