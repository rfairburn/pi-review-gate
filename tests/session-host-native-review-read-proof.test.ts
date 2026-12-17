/**
 * #754: the matched-Stop read-only proof that native observation admission
 * lends the independent status activity gate. These drive the real
 * `NativeReviewObservations` against an in-memory armed review window: no
 * workspace, process, or temporary file is created.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { EvidenceEvent } from "../src/evidence";
import { NativeReviewObservations, type NativeReviewToolObservation } from "../src/session-host/native-review-observations";
import { beginAgentRun, createState, rememberUserRequest, setReviewWindowCheckpointBaseline } from "../src/state";

type Fragment = Omit<EvidenceEvent, "sequence" | "exchangeSequence">;

const TURN = "turn-1";

function armed() {
  const state = createState();
  rememberUserRequest(state, "inspect the repository");
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: "/workspace", capturedAt: "2026-01-01T00:00:00.000Z" });
  const window = state.reviewWindow!;
  const observations = new NativeReviewObservations();
  observations.openPrompt(observations.cut("UserPromptSubmit", TURN), window);
  return { window, observations };
}

/** The producer's wire shape: no marker; an extra structural field only where a test adds one. */
function edge(phase: Fragment["phase"], toolName: string, summary: string, extra?: object): Fragment {
  return { phase, toolName, summary, candidatePaths: [], riskSignals: [], ...extra };
}

function read(toolId: string, overrides: Partial<NativeReviewToolObservation> = {}): NativeReviewToolObservation {
  return {
    sessionId: "session", turnId: TURN, toolId, readOnly: true,
    call: edge("tool_call", "Bash", `${toolId} call`),
    result: edge("tool_result", "Bash", `${toolId} result`),
    ...overrides,
  };
}

/** A managed own-server inspection: read-only, with a deliberately incomplete result. */
function managedInspect(toolId: string): NativeReviewToolObservation {
  return {
    sessionId: "session", turnId: TURN, toolId, readOnly: true, incomplete: true,
    call: edge("tool_call", "mcp__host__SubtasksInspect", `${toolId} call`),
  };
}

function write(toolId: string): NativeReviewToolObservation {
  return {
    sessionId: "session", turnId: TURN, toolId, readOnly: false,
    call: { phase: "tool_call", toolName: "Write", summary: `${toolId} call`, candidatePaths: ["index.ts"], riskSignals: [] },
    result: { phase: "tool_result", toolName: "Write", summary: `${toolId} result`, candidatePaths: [], riskSignals: [] },
  };
}

function proofIds(observations: NativeReviewObservations, cut: ReturnType<NativeReviewObservations["cut"]>, window: ReturnType<typeof armed>["window"]) {
  const proof = observations.readOnlyProof(cut, window);
  return proof === undefined ? undefined : { turnId: proof.turnId, toolIds: [...proof.tools.keys()].sort() };
}

test("#754: a complete read-only pair is proved at its matched Stop and both edges derive the invocation marker", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_read"), false);
  const cut = observations.cut("Stop", TURN);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_read"] });
  observations.prepare(cut, window, true);
  const events = window.evidence.events as (EvidenceEvent & { readOnlyInvocation?: unknown })[];
  assert.deepEqual(events.map((event) => [event.summary, event.readOnlyInvocation]),
    [["toolu_read call", true], ["toolu_read result", true]]);
});

test("#754: mixed read and write turns prove only the exact read identity", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_read"), false);
  observations.note(window, write("toolu_write"), false);
  const cut = observations.cut("Stop", TURN);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_read"] });
  assert.equal(observations.hasReviewablePair(cut, window), true, "the write still authorizes review evidence");
});

test("#754: a wire marker on a non-read-only decision is ignored and proves nothing", () => {
  const { window, observations } = armed();
  const marker = { readOnlyInvocation: true };
  observations.note(window, read("toolu_claimed", {
    readOnly: false,
    call: edge("tool_call", "Bash", "claimed call", marker),
    result: edge("tool_result", "Bash", "claimed result", marker),
  }), false);
  const cut = observations.cut("Stop", TURN);
  assert.equal(observations.readOnlyProof(cut, window), undefined);
  observations.prepare(cut, window, true);
  for (const event of window.evidence.events as (EvidenceEvent & { readOnlyInvocation?: unknown })[]) {
    assert.equal(event.readOnlyInvocation, undefined);
  }
});

test("#754: a wire marker is never required or read; the decision alone derives it", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_odd", { result: edge("tool_result", "Bash", "odd", { readOnlyInvocation: "yes" }) }), false);
  const cut = observations.cut("Stop", TURN);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_odd"] });
  observations.prepare(cut, window, true);
  for (const event of window.evidence.events as (EvidenceEvent & { readOnlyInvocation?: unknown })[]) {
    assert.equal(event.readOnlyInvocation, true);
  }
});

test("#754: a managed inspection's incomplete result is not a proof and does not poison an unrelated read", () => {
  const { window, observations } = armed();
  observations.note(window, managedInspect("toolu_inspect"), false);
  observations.note(window, read("toolu_read"), false);
  const cut = observations.cut("Stop", TURN);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_read"] });
  assert.equal(observations.hasReviewablePair(cut, window), false, "the Tools-only pair gate is unchanged");
});

test("#754: a read whose result has not arrived by the Stop is not a proof; a complete read beside it is", () => {
  const { window, observations } = armed();
  const { result: _result, ...callOnly } = read("toolu_pending");
  observations.note(window, callOnly, false);
  observations.note(window, read("toolu_read"), false);
  const cut = observations.cut("Stop", TURN);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_read"] });
  // A late result after the receipt cannot revise the frozen boundary.
  observations.note(window, read("toolu_pending", { call: undefined }), false);
  assert.deepEqual(proofIds(observations, cut, window), { turnId: TURN, toolIds: ["toolu_read"] });
});

test("#754: an invalid edge disproves only its own identity", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_read"), false);
  observations.note(window, read("toolu_bad", { result: { ...edge("tool_result", "Bash", "bad"), riskSignals: [1 as unknown as string] } }), false);
  assert.deepEqual(proofIds(observations, observations.cut("Stop", TURN), window), { turnId: TURN, toolIds: ["toolu_read"] });
});

test("#754: disagreeing decisions for one identity are never a proof", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_split", { result: undefined, incomplete: undefined }), false);
  observations.note(window, read("toolu_split", { call: undefined, readOnly: false }), false);
  assert.equal(observations.readOnlyProof(observations.cut("Stop", TURN), window), undefined);
});

test("#754: a mismatched Stop or a scoped gap lends no proof", () => {
  const mismatched = armed();
  mismatched.observations.note(mismatched.window, read("toolu_read"), false);
  assert.equal(mismatched.observations.readOnlyProof(mismatched.observations.cut("Stop", "turn-2"), mismatched.window), undefined);

  const gapped = armed();
  gapped.observations.note(gapped.window, read("toolu_read"), false);
  gapped.observations.noteGap(gapped.window, undefined);
  assert.equal(gapped.observations.readOnlyProof(gapped.observations.cut("Stop", TURN), gapped.window), undefined);

  const foreign = armed();
  foreign.observations.note(foreign.window, read("toolu_read", { turnId: "turn-other" }), false);
  assert.equal(foreign.observations.readOnlyProof(foreign.observations.cut("Stop", TURN), foreign.window), undefined);
});

test("#754: a proof carries the admitted tool name, and edges naming different tools prove nothing", () => {
  const { window, observations } = armed();
  observations.note(window, read("toolu_inspect", {
    call: edge("tool_call", "SubtasksInspect", "inspect call"),
    result: edge("tool_result", "SubtasksInspect", "inspect result"),
  }), false);
  observations.note(window, read("toolu_renamed", { result: edge("tool_result", "Read", "renamed result") }), false);
  const proof = observations.readOnlyProof(observations.cut("Stop", TURN), window);
  assert.deepEqual(proof && [...proof.tools], [["toolu_inspect", "SubtasksInspect"]]);
});
