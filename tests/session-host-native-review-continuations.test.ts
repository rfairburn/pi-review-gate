import test from "node:test";
import assert from "node:assert/strict";
import { ManagedReviewContinuations } from "../src/session-host/native-review-continuations";
import { formatManagedPrompt } from "../src/session-host/native-managed-prompt";
import type { ManagedNativeEvent } from "../src/execution/wake-delivery";

const completion = (id: string): ManagedNativeEvent => ({
  customType: "pi-review-subtask-event", kind: "completion", executionId: "group", taskId: id,
  state: "landed", content: `Task ${id} landed`, diagnostic: undefined,
  delivery: { deliverAs: "steer", triggerTurn: true },
});

for (const backend of ["claude", "codex"] as const) {
  test(`#1214 ${backend}: review waits for the parent's completion turn, not just zero active tasks`, () => {
    const run = { signal: new AbortController().signal, isCurrent: () => true };
    ManagedReviewContinuations.attach(run);
    const pending = ManagedReviewContinuations.forRun(run)!;
    const identity = (turn: string) => ({ backend, sessionId: "owner", ...(backend === "claude" ? { promptId: turn } : { turnId: turn }) });
    pending.expect(completion("first"));
    pending.expect(completion("second"));
    const revision = pending.revision;
    pending.observe({ ...identity("initial"), event: "Stop" });
    assert.equal(pending.pending, 2);
    const prompt = formatManagedPrompt(completion("first").content);
    pending.observe({ ...identity("one"), event: "UserPromptSubmit", prompt });
    pending.observe({ ...identity("initial"), event: "Stop" });
    assert.equal(pending.pending, 2, "an older Stop does not settle a newer result");
    pending.observe({ ...identity("one"), event: "Stop" });
    pending.observe({ ...identity("one"), event: "Stop" });
    assert.equal(pending.pending, 1);
    pending.observe({ ...identity("two"), event: "UserPromptSubmit", prompt: formatManagedPrompt(completion("second").content) });
    pending.observe({ ...identity("two"), event: "Stop" });
    assert.equal(pending.pending, 0);
    assert.equal(pending.revision, revision);
    assert.equal(ManagedReviewContinuations.forRun({ ...run }), undefined, "the next run inherits nothing");
  });
}

test("#1214 unconfirmed steering can be followed by inspecting the exact outcome and finishing the turn", () => {
  const pending = new ManagedReviewContinuations();
  const earlier = pending.inspecting("task");
  const attempt = pending.expect(completion("task"))!;
  attempt.uncertain();
  attempt.failed();
  earlier();
  pending.inspecting("other")();
  const stop = { backend: "codex", event: "Stop", sessionId: "owner" } as const;
  pending.observe({ ...stop, turnId: "first" });
  assert.equal(pending.pending, 1);
  pending.inspecting("task")();
  assert.equal(pending.pending, 1);
  pending.observe({ ...stop, turnId: "second" });
  assert.equal(pending.pending, 0);
});

test("#1214 a placed Codex queue row must finish, and a refused delivery creates no phantom turn", () => {
  const pending = new ManagedReviewContinuations();
  pending.expect(completion("placed"))!.placed("queued-turn");
  pending.expect(completion("failed"))!.failed();
  const stop = { backend: "codex", event: "Stop", sessionId: "owner" } as const;
  pending.observe({ ...stop, turnId: "other" });
  assert.equal(pending.pending, 1);
  pending.observe({ ...stop, turnId: "queued-turn" });
  assert.equal(pending.pending, 0);
});
