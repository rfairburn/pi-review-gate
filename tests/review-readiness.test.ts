import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GenericCliAdapter } from "../src/adapters/generic-cli";
import { createWorkspaceSnapshot } from "../src/capture";
import { runReview } from "../src/review";
import { ReviewReadinessController, type ReviewReadiness, withLandingConflicts } from "../src/review-readiness";
import { beginAgentRun, createState, hasPendingReviewActivity, setReviewWindowBaseline } from "../src/state";
import { fakeNeedsChangesConfig } from "./helpers";

test("readiness loss invalidates the entire assessment, not just one check", async () => {
  for (const changed of [
    { state: "unknown", detail: "shell status unavailable" },
    { state: "running", count: 1, detail: "build still running" },
    { state: "idle", revision: 3 },
    { state: "idle" },
  ] as const) {
    let fact: ReviewReadiness = { state: "idle", revision: 1 };
    const attempt = new ReviewReadinessController(() => fact);
    assert.equal(await attempt.check(), true);
    fact = changed;
    assert.equal(await attempt.check(), false);
    fact = { state: "idle", revision: 1 };
    assert.equal(await attempt.check(), false);
    assert.match(attempt.notice("Resume next turn."), /Review remains pending. Resume next turn/);
    assert.equal(await new ReviewReadinessController(() => fact).check(), true);
  }
});

test("readiness handles an unavailable source and releases a cancelled check without waiting for the provider", async () => {
  const unavailable = new ReviewReadinessController(async () => { throw new Error("private failure"); });
  assert.equal(await unavailable.check(), false);
  assert.doesNotMatch(unavailable.notice("Retry next turn."), /private failure/);
  const stop = new AbortController();
  const blocked = new ReviewReadinessController(() => new Promise<ReviewReadiness>(() => {}), stop.signal);
  const reading = blocked.check();
  await Promise.resolve();
  stop.abort();
  assert.equal(await reading, false);
  assert.equal(blocked.deferred, false, "aborted requests retain their own cancellation semantics");
});

for (const phase of ["before capture", "before invocation", "during review"] as const) {
  test(`#1214 work starts ${phase}: no stale verdict, the original change is reviewed on retry`, async t => {
    const cwd = await mkdtemp(join(tmpdir(), "readiness-"));
    const state = createState();
    beginAgentRun(state);
    const window = state.reviewWindow!;
    t.after(async () => {
      if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    });
    const config = fakeNeedsChangesConfig();
    const file = join(cwd, "work.ts");
    await writeFile(file, "original\n");
    const before = await createWorkspaceSnapshot(cwd, config);
    setReviewWindowBaseline(state, before);
    await writeFile(file, "partial\n");
    let revision = 0;
    const observe = (): ReviewReadiness => ({ state: "idle", revision });
    const readiness = new ReviewReadinessController(observe);
    assert.ok(await readiness.check());
    const adapter = t.mock.method(GenericCliAdapter.prototype, "run", async () => {
      if (phase === "during review" && !revision) revision++;
      return { reviewerId: "test", verdict: "pass", summary: "reviewed", findings: [] };
    });
    const input = { cwd, before, config, window, request: "finish work", requireNewToolActivity: true };
    if (phase === "before capture") revision++;
    const first = await runReview({ ...input, readiness, qualifyingToolActivity: true,
      onInvocationPrepared: () => { if (phase === "before invocation") revision++; },
    });
    assert.equal(first.noReviewReason, "background_deferred");
    assert.equal(first.result, undefined);
    assert.equal(adapter.mock.callCount(), phase === "during review" ? 1 : 0);
    assert.equal(window.reviewHistory.length, 0);
    if (phase !== "before capture") {
      assert.ok(hasPendingReviewActivity(window));
      const note = await readFile(join(window.bundleDir!, "reviews", "0001", "CANCELED.md"), "utf8");
      assert.match(note, /background readiness/);
    }
    await writeFile(file, "finished\n");
    beginAgentRun(state);
    const retried = await runReview({ ...input, readiness: new ReviewReadinessController(observe),
      qualifyingToolActivity: phase === "before capture", pendingReviewActivity: hasPendingReviewActivity(window) });
    assert.equal(retried.result?.verdict, "pass");
    assert.match(window.exchanges.at(-1)!.workspacePatch, /-original\n\+finished/);
  });
}

test("an unresolved landing conflict names its task and how to clear it", () => {
  assert.deepEqual(withLandingConflicts({ state: "idle", revision: 1 }, []), { state: "idle", revision: 1 });
  const held = withLandingConflicts({ state: "idle", revision: 1 }, ["task-1: worker"]);
  assert.ok(held.state === "running" && held.count === 1);
  assert.match(held.detail!, /task-1: worker.*SubtasksMarkClean/);
  const unknown = withLandingConflicts({ state: "unknown", detail: "census unavailable" }, ["task-1: worker"]);
  assert.ok(unknown.state === "unknown" && unknown.detail.startsWith("census unavailable; "));
});
