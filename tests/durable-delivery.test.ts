import assert from "node:assert/strict";
import test from "node:test";
import { dispatchModelDelivery, queueModelDelivery } from "../src/durable-delivery";
import { createState } from "../src/state";

test("#1218 a failed claim save leaves feedback queued for a later shutdown save", async () => {
  const delivery = queueModelDelivery(createState(), { kind: "review_transmission", channel: "follow_up", message: "feedback",
    reviewContext: { windowId: 1, exchangeSequence: 2 } });
  await assert.rejects(dispatchModelDelivery({ delivery, persist: async () => { throw new Error("save failed"); },
    deliver: async () => assert.fail("no dispatch before a successful claim") }), /save failed/);
  assert.equal(delivery.status, "queued");
  assert.equal(delivery.dispatchStartedAt, undefined);
});

test("#1218 a failed claim cannot requeue manual feedback without a durable review identity", async () => {
  for (const kind of ["review_transmission", "review_authorization"] as const) {
    const delivery = queueModelDelivery(createState(), { kind, channel: "follow_up", message: "feedback" });
    await assert.rejects(dispatchModelDelivery({ delivery, persist: async () => { throw new Error("save failed"); },
      deliver: async () => assert.fail("no dispatch before a successful claim") }), /save failed/);
    assert.equal(delivery.status, "dispatching");
    await assert.rejects(dispatchModelDelivery({ delivery, persist: () => {},
      deliver: async () => assert.fail("cannot replay unscoped feedback") }), /uncertain prior dispatch/);
  }
});

test("durable deliveries persist queued, dispatching, delivered, and uncertain transitions", async () => {
  const state = createState();
  const delivery = queueModelDelivery(state, {
    kind: "reviewer_answer",
    channel: "steer",
    message: "answer",
  });
  assert.equal(delivery.status, "queued");
  assert.equal(queueModelDelivery(state, {
    kind: "reviewer_answer",
    channel: "steer",
    message: "answer",
  }), delivery, "a deterministic delivery id must deduplicate the same message");

  const persisted: string[] = [];
  assert.equal(await dispatchModelDelivery({
    delivery,
    persist: () => { persisted.push(delivery.status); },
    deliver: async () => true,
  }), true);
  assert.deepEqual(persisted, ["dispatching", "delivered"]);

  const uncertain = queueModelDelivery(state, {
    kind: "queued_user_input",
    channel: "follow_up",
    message: "later",
  });
  await assert.rejects(dispatchModelDelivery({
    delivery: uncertain,
    persist: () => undefined,
    deliver: async () => { throw new Error("acknowledgement failed"); },
  }), /acknowledgement failed/);
  assert.equal(uncertain.status, "uncertain");
  await assert.rejects(dispatchModelDelivery({
    delivery: uncertain,
    persist: () => undefined,
    deliver: async () => true,
  }), /cannot be duplicated automatically/);
});

test("a delivery whose caller lost its context during the dispatching persist is cancelled, never sent", async () => {
  const state = createState();
  const delivery = queueModelDelivery(state, {
    kind: "review_transmission",
    channel: "follow_up",
    message: "reviewer feedback for a window that no longer exists",
  });
  let owned = true;
  const persisted: string[] = [];
  let sends = 0;
  const delivered = await dispatchModelDelivery({
    delivery,
    persist: () => {
      persisted.push(delivery.status);
      // The `dispatching` record is persisted, and its await is where the
      // originating review window is cleared before anything is handed to the
      // transport.
      if (delivery.status === "dispatching") owned = false;
    },
    canDeliver: () => owned,
    deliver: async () => { sends += 1; return true; },
  });
  assert.equal(delivered, false, "the cancelled dispatch reports no delivery");
  assert.equal(sends, 0, "nothing was handed to the transport");
  assert.equal(delivery.status, "cancelled", "the record is cancelled, never an uncertain dispatch");
  assert.equal(delivery.dispatchStartedAt, undefined, "the record carries no in-flight dispatch marker");
  assert.match(delivery.diagnostic ?? "", /originating review window changed/);
  assert.deepEqual(persisted, ["dispatching", "cancelled"], "both the claim and its cancellation are durable");
});
