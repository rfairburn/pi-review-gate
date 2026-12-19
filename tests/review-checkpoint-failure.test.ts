import assert from "node:assert/strict";
import test from "node:test";
import {
  clearReviewCheckpointFailure, describeReviewCheckpointFailure, rememberReviewCheckpointFailure, reviewCaptureTimeoutDetail, reviewCheckpointFailureFor,
  snapshotFallbackWarning, snapshotReviewDisabledWarning,
} from "../src/review-checkpoint-failure";
import { ReviewEvidenceCaptureFailure } from "../src/review-evidence";
import type { ReviewWindow } from "../src/state";

// Synthetic credential-shaped value; never a real secret.
const TOKEN = "synthetic0token0value0abcdef123456";

test("a token separated from its scheme by a non-whitespace control character is redacted after flattening", () => {
  for (const separator of ["\u0085", "\u0000", "\u001f", "\u2028"]) {
    const typed = describeReviewCheckpointFailure("baseline capture", { status: "failed", reason: "git_failed", detail: `auth Bearer${separator}${TOKEN} rejected` });
    const rejected = describeReviewCheckpointFailure("baseline capture", new Error(`auth Bearer${separator}${TOKEN} rejected`));
    for (const description of [typed, rejected]) {
      assert.doesNotMatch(description, new RegExp(TOKEN), JSON.stringify(separator));
      assert.match(description, /\[REDACTED\]/);
      assert.doesNotMatch(description, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    }
    assert.ok(!snapshotFallbackWarning(`Bearer${separator}${TOKEN}`).includes(TOKEN));
    assert.ok(!snapshotReviewDisabledWarning(`Bearer${separator}${TOKEN}`).includes(TOKEN));
  }
});

test("authorization diagnostics redact both the scheme and the credential", () => {
  const basic = Buffer.from("synthetic:password").toString("base64");
  for (const [header, credential] of [
    [`Authorization: Basic ${basic}`, basic],
    [`authorization=basic ${basic}`, basic],
    [`Proxy-Authorization: Basic\u0085${basic}`, basic],
    [`Authorization: Bearer\u0085 ${TOKEN}`, TOKEN],
    [`"Authorization": "Bearer ${TOKEN}"`, TOKEN],
    [`Authorization: token ${TOKEN}`, TOKEN],
    [`Authorization: ApiKey ${TOKEN}`, TOKEN],
    [`Proxy-Authorization: Digest username="synthetic",\n  response="${TOKEN}"`, TOKEN],
    [`Authorization: Digest username="synthetic",\r\n\tresponse="${TOKEN}"\nnext line`, TOKEN],
  ] as const) {
    for (const failure of [new Error(`request failed: ${header}`), { status: "failed", reason: "git_failed", detail: `request failed: ${header}` }]) {
      const detail = describeReviewCheckpointFailure("baseline capture", failure);
      assert.ok(!detail.includes(credential), `${JSON.stringify(header)} → ${detail}`);
      assert.match(detail, /\[REDACTED\]/);
      assert.ok(!snapshotFallbackWarning(detail).includes(credential));
      assert.ok(!snapshotReviewDisabledWarning(header).includes(credential));
    }
  }
});

test("multiline secrets are still redacted, and descriptions are one bounded line", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
  const description = describeReviewCheckpointFailure("baseline capture", { status: "failed", reason: "raw_checkpoint_failed", detail: `${pem}\n${"x".repeat(1000)}` });
  assert.doesNotMatch(description, /MIIEvQ|BEGIN PRIVATE KEY/);
  assert.doesNotMatch(description, /\n/);
  assert.ok(description.length < 400);
  assert.ok(description.endsWith("…"));
  assert.equal(describeReviewCheckpointFailure("baseline capture", { status: "unsupported", reason: "submodule_tracked" }),
    "baseline capture failed (submodule_tracked): no detail");
  assert.equal(describeReviewCheckpointFailure("baseline capture", "plain rejection"), "baseline capture failed (rejected): plain rejection");
});

test("the queued window failure is runtime-only and the first unconsumed failure wins", () => {
  const window = {} as ReviewWindow;
  assert.equal(reviewCheckpointFailureFor(undefined), undefined);
  assert.equal(reviewCheckpointFailureFor(window), undefined);
  rememberReviewCheckpointFailure(window, "original");
  rememberReviewCheckpointFailure(window, "later");
  assert.equal(reviewCheckpointFailureFor(window), "original");
  assert.equal(JSON.stringify(window), "{}", "nothing is written onto the window record");
  clearReviewCheckpointFailure(window);
  assert.equal(reviewCheckpointFailureFor(window), undefined);
});

test("only a marked acquisition failure is named as an expired capture deadline", () => {
  const detail = "Review checkpoint capture timed out after 1234 ms.";
  const expected = "baseline capture failed (capture_timeout): Review checkpoint capture timed out after 1234 ms";
  const eligible = { status: "failed", reason: "raw_checkpoint_failed", detail, evidenceCaptureFailure: true };
  assert.equal(describeReviewCheckpointFailure("baseline capture", eligible), expected);
  assert.equal(describeReviewCheckpointFailure("baseline capture", new ReviewEvidenceCaptureFailure("wrapped", { cause: new Error(detail) })), expected);
  for (const warning of [snapshotFallbackWarning(expected), snapshotReviewDisabledWarning(expected)]) assert.ok(warning.includes(expected));
  // An unmarked or unconfirmed outcome keeps its own reason.
  for (const other of [
    { status: "failed", reason: "cleanup_unconfirmed", detail },
    { status: "failed", reason: "aborted", detail: "Operation cancelled." },
    { ...eligible, detail: "cannot read timed out after 1234 ms.txt" },
  ]) {
    assert.equal(reviewCaptureTimeoutDetail(other), undefined);
    assert.ok(describeReviewCheckpointFailure("baseline capture", other).startsWith(`baseline capture failed (${other.reason}): `));
  }
});
