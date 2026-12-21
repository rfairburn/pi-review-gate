import assert from "node:assert/strict";
import test from "node:test";
import { automaticReviewFailureNotice, reviewerFailureNotice } from "../src/review-failure";
import { ReviewEvidenceCaptureFailure } from "../src/review-evidence";
import { isProvenCancellation } from "../src/review";

const failure = automaticReviewFailureNotice;

test("a hook disconnect, interruption and timeout do not establish user cancellation", () => {
  const disconnected = failure({ kind: "disconnected" });
  assert.match(disconnected, /hook disconnected/);
  assert.doesNotMatch(disconnected, /cancelled|passed/);
  assert.match(failure({ kind: "interrupted" }), /interrupted; no verdict was recorded/);
  assert.match(failure({ kind: "timeout" }), /time limit.*not reviewed/);
  assert.match(failure({ kind: "cancelled" }), /review cancelled; reviewer process termination unconfirmed/);
  const controller = new AbortController();
  controller.abort(new Error("socket closed"));
  assert.equal(isProvenCancellation(controller.signal, controller.signal.reason), true);
  assert.equal(isProvenCancellation(controller.signal, new Error("socket closed")), false);
  assert.equal(isProvenCancellation(controller.signal, new Error("aborted")), false);
});

test("an escaped evidence failure remains distinct from an unexpected exception and a recorded verdict", () => {
  const error = new ReviewEvidenceCaptureFailure("capture refused");
  const notice = failure({ kind: "failure", error, snapshotFailureFallback: false, retryAt: "a later turn" });
  assert.match(notice, /fallback is Off.*not reviewed.*later turn/);
  assert.doesNotMatch(notice, /Tools only|later Stop/);
  const recorded = failure({ kind: "failure", error, recorded: true });
  assert.match(recorded, /recorded in memory/);
  assert.doesNotMatch(recorded, /not reviewed|passed/);
  const unexpected = failure({ kind: "failure", error: new Error("bad\n\u001b[31m" + "x".repeat(2000)) });
  assert.doesNotMatch(unexpected, /[\n\u001b]/);
  assert.ok(unexpected.length < 500);
  assert.match(failure({ kind: "failure", error: Object.create(null) }), /unexpected error/);
});

test("an aggregate reviewer error identifies a reviewer timeout without relabeling it a hook deadline", () => {
  const result = { reviewerId: "gate", verdict: "error" as const, summary: "failed", findings: [], error: "reviewer_error" };
  assert.doesNotMatch(reviewerFailureNotice({ result }), /timed out/);
  const message = reviewerFailureNotice({ result, reviewerResults: [{ ...result, reviewerId: "slow", error: "timeout" }] });
  assert.match(message, /reviewer failed .*reviewer timed out/);
  assert.doesNotMatch(message, /hook|cancelled|not reviewed/);
});
