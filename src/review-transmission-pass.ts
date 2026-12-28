/**
 * The rendering and recording steps every host that runs a completed review
 * shares.
 *
 * A finished {@link runReview} has already produced its verdict, its immutable
 * bundle, and its reviewed after-baseline descriptor. What is left is to render
 * the model-visible transmission from the bundle, and then to record the
 * reviewer's feedback into the review window so the next turn is reviewed
 * against what was just reviewed. The order matters: recording before the
 * message exists would arm a response exchange the model was never told about.
 *
 * They are two calls, not one, because rendering yields and every recording
 * host has its own checks to repeat before the feedback counts as delivered:
 * `/review-now` and the Pi automatic review re-prove that the window and
 * exchange are still theirs, and the native coordinator also bounds the text
 * for its transport and confirms the request is still alive. Delegated workers
 * only render here; their lifecycles own their recording.
 *
 * What a host does with an incomplete run output is also its own choice, made
 * before it calls in here.
 *
 * This module exists so the native row coordinator
 * (./session-host/native-review-coordinator) performs exactly these steps
 * without importing the Pi activation path, and so the hosts can never drift
 * apart on what "the review was transmitted" means. It carries no Pi import:
 * everything here is state, transmission rendering, and the run output.
 *
 * Durability is deliberately NOT part of this step. A caller that persists
 * state owns when the save happens and what a failed save means; the release
 * rule a caller must apply when this rejects is documented at the call site,
 * because it depends on whether the caller ever made the new descriptor
 * reachable from its own state.
 */

import type { ReviewRunOutput } from "./review";
import { recordReviewerFeedbackAndArmExchange, type ReviewGateState } from "./state";
import { createReviewTransmissionMessage, type ReviewTransmissionAction } from "./transmission";

/** One transmission's recording intent: who asked, and what the verdict does. */
export interface ReviewTransmissionPass {
  state: ReviewGateState;
  output: ReviewRunOutput;
  source: "automatic" | "manual";
  disposition: "sent_for_correction" | "sent_for_observation" | "sent_at_cap" | "sent_review_error";
  action: ReviewTransmissionAction;
}

/**
 * Render the exact model-visible transmission for one finished review, without
 * recording anything. A rejection means the review produced no deliverable
 * message and nothing was recorded.
 */
export function renderReviewTransmissionMessage(input: {
  output: ReviewRunOutput;
  action: ReviewTransmissionAction;
}): Promise<string> {
  return createReviewTransmissionMessage({
    evidenceMethod: input.output.evidenceMethod,
    evidenceCoverageNotice: input.output.evidenceCoverageNotice,
    invocationDir: input.output.invocationDir!,
    reviewSequence: input.output.reviewSequence!,
    gateVerdict: input.output.result!.verdict,
    reviewerResults: input.output.reviewerResults!,
    bundleDir: input.output.bundleDir!,
    action: input.action,
  });
}

/**
 * Record the reviewer's feedback into the window and arm the response exchange
 * the reviewed baseline belongs to. Call this only once the rendered message is
 * genuinely going to its reader: arming a response exchange for feedback that
 * was never delivered makes the next turn look like an answered correction.
 */
export function recordReviewTransmissionPass(input: {
  state: ReviewGateState;
  output: ReviewRunOutput;
  source: "automatic" | "manual";
  disposition: ReviewTransmissionPass["disposition"];
}): void {
  recordReviewerFeedbackAndArmExchange(input.state, {
    result: input.output.result!,
    reviewerResults: input.output.reviewerResults,
    reviewSequence: input.output.reviewSequence,
    source: input.source,
    disposition: input.disposition,
    reviewedBaseline: input.output.reviewedBaseline!,
    snapshotCompared: input.output.evidenceMethod === "snapshot",
    displayLabels: input.output.reviewerDisplayLabels,
  });
}
