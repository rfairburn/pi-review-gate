import assert from "node:assert/strict";
import test from "node:test";
import { projectObservedToolEvidence } from "../src/evidence";
import { isReviewableToolObservation } from "../src/review-evidence";
import { invocationCases } from "./invocation-cases";

test("native shell projections share the same positive write decision", () => {
  for (const [command, quiet] of invocationCases) {
    for (const [adapter, toolName] of [["claude", "Bash"], ["codex", "bash"]] as const) {
      const { event } = projectObservedToolEvidence({ stage: "start", toolName, adapter, toolInput: { command } });
      assert.equal(isReviewableToolObservation(event), !quiet, command);
    }
  }
});

test("native gaps, unknown labels and result text never supply a write", () => {
  for (const toolName of ["Bash", "unknown", "mcp__other__Edit"]) {
    for (const stage of ["start", "end"] as const) {
      const { event } = projectObservedToolEvidence({ stage, toolName, adapter: "claude", result: "touch file" });
      assert.equal(isReviewableToolObservation(event), false);
    }
  }
});
