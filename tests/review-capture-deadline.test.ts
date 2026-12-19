import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { checkReviewCaptureSignal, ReviewCaptureTimeoutError, withReviewCaptureDeadline } from "../src/review-capture-deadline";

test("expiry waits for producer shutdown and late publication disposal", async () => {
  const events: string[] = [];
  const parent = new AbortController();
  await assert.rejects(withReviewCaptureDeadline(20, parent.signal, async signal => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    await setImmediate();
    events.push("closed");
    return "late";
  }, async result => {
    await setImmediate();
    events.push(`discarded ${result}`);
  }), ReviewCaptureTimeoutError);
  assert.deepEqual(events, ["closed", "discarded late"]);
  assert.equal(parent.signal.aborted, false);
  assert.deepEqual(getEventListeners(parent.signal, "abort"), []);
});

test("one monotonic deadline spans synchronous phases without a timer turn", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let reachedPublication = false;
  await assert.rejects(withReviewCaptureDeadline(undefined, undefined, async signal => {
    now += 3000;
    checkReviewCaptureSignal(signal);
    now += 2000;
    checkReviewCaptureSignal(signal);
    reachedPublication = true;
  }), /timed out after 5000 ms/);
  assert.equal(reachedPublication, false);
});

test("a nested workspace read observes the earlier enclosing deadline synchronously", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let continued = false;
  await assert.rejects(withReviewCaptureDeadline(500, undefined, async outer => {
    now = 400;
    await withReviewCaptureDeadline(500, outer, async inner => {
      now = 501;
      checkReviewCaptureSignal(inner);
      continued = true;
    });
  }), /timed out after 500 ms/);
  assert.equal(continued, false);
});

test("capture preserves caller cancellation and permits long safe-integer budgets", async () => {
  const parent = new AbortController();
  const reason = new Error("cancelled by caller");
  assert.equal(await withReviewCaptureDeadline(Number.MAX_SAFE_INTEGER, parent.signal, async () => 42), 42);
  await assert.rejects(withReviewCaptureDeadline(undefined, parent.signal, async signal => {
    parent.abort(reason);
    assert.equal(signal.reason, reason);
    throw new Error("capture interrupted");
  }), error => error === reason);
  assert.deepEqual(getEventListeners(parent.signal, "abort"), []);
});
