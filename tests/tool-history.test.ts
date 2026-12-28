import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createReviewBundle, createReviewerQuestionBundle, removeReviewBundle, stageNativeReviewBundle, syncReviewWindowArtifacts } from "../src/bundle";
import {
  buildEvidenceBundle, createEvidenceState, projectObservedToolEvidence, recordObservedToolEventEvidence,
  recordToolCallEvidence, recordToolResultEvidence, type EvidenceEvent,
} from "../src/evidence";
import type { ToolHistory } from "../src/tool-history";
import { readReviewerEvidence, type IndexRow } from "./reviewer-evidence";

const input = { cwd: process.cwd(), request: "fix script and verify", submittedChanges: [], patch: "" };
function command(sequence: number, id: string, output: string, failed: boolean, childAgentId?: string): EvidenceEvent[] {
  const base = { toolName: "bash", observationId: id, childAgentId, candidatePaths: [], riskSignals: [] };
  return [
    { ...base, sequence, phase: "tool_call", summary: "npm run check", detail: "npm run check" },
    { ...base, sequence: sequence + 1, phase: "tool_result", summary: output.slice(0, 80), detail: output, isError: failed },
  ];
}

/** Audit every fixture's published rows independently of the writer. Never
 * normalize the summary itself: a different status or excerpt is meaningful. */
async function auditPublishedToolHistory(dir: string, rows: readonly IndexRow[]) {
  for (const row of rows) {
    if (row.detailPath) assert.equal(row.detail, undefined, "external detail must not also be inline");
    const detail = row.detailPath ? await readFile(join(dir, row.detailPath), "utf8") : row.detail;
    if (row.summary === undefined || detail === undefined) continue;
    const copies = [detail, detail.replace(/\s+/g, " ").trim()];
    try { copies.push(JSON.stringify(JSON.parse(detail))); }
    catch { /* Ordinary diagnostic text need not be JSON. */ }
    assert.ok(!copies.some(copy => row.summary === copy || row.summary === "error: " + copy),
      "redundant summary for " + row.toolName + " #" + row.sequence);
  }
}

async function currentHistory(dir: string): Promise<ToolHistory> {
  return JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).toolHistory;
}
async function readPass(dir: string, invocation: string) {
  const snapshot = JSON.parse(await readFile(join(invocation, "evidence.json"), "utf8"));
  assert.equal("toolHistory" in snapshot, false, "only the manifest owns the segment list");
  const history = { segments: (await currentHistory(dir)).segments.slice(0, snapshot.toolSegmentCount) };
  const rows: IndexRow[] = [];
  for (const segment of history.segments) {
    const page = await readFile(join(dir, segment.index), "utf8");
    const count = segment.ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0);
    assert.equal(page.trimEnd().split("\n").length, count + 2, "one line per event plus array delimiters");
    rows.push(...JSON.parse(page));
  }
  await auditPublishedToolHistory(dir, rows);
  return { history, rows };
}

test("#1260 a reviewer can retrieve a previous long failure and current rerun without duplicating the initial worker pass", async t => {
  const state = createEvidenceState();
  const log = "test output\n".repeat(1800) + "EARLY-FAILURE-1260";
  state.events.push(...command(1, "test-1", log, true));
  const first = await createReviewBundle({ ...input, evidenceMethod: "tool-only", evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(first.dir));
  const { dir } = first;
  const initial = await readPass(dir, first.invocationDir);
  const original = await readFile(join(dir, initial.history.segments[0]!.index));
  assert.match(first.bundlePrompt, /REVIEW.md/);
  assert.match(await readFile(join(dir, "REVIEW.md"), "utf8"), /tool-events.json/);
  assert.doesNotMatch(first.prompt + first.bundlePrompt, /EARLY-FAILURE-1260/);
  await writeFile(join(first.invocationDir, "review-telemetry.json"), JSON.stringify({ reviewers: [{ verdict: "needs_changes" }] }));
  state.events.push(...command(3, "test-2", "verification succeeded", false));
  const second = await createReviewBundle({ ...input, dir, reviewSequence: 2, evidenceMethod: "tool-only", evidence: buildEvidenceBundle(state, []) });
  const { history, rows } = await readPass(dir, second.invocationDir);
  assert.equal((await currentHistory(dir)).reviewedSegments, 1);
  assert.deepEqual(history.segments.map(segment => segment.ranges), [[[1, 2]], [[3, 4]]]);
  assert.deepEqual(rows.map(row => row.relatedSequence), [2, 1, 4, 3]);
  const failure = rows.find(row => row.outcome === "failure")!;
  assert.equal(await readFile(join(dir, failure.detailPath!), "utf8"), log);
  assert.equal(rows.find(row => row.outcome === "success")!.summary, "verification succeeded");
  assert.deepEqual(await readFile(join(dir, initial.history.segments[0]!.index)), original);
  assert.deepEqual(await readPass(dir, first.invocationDir), initial);
  assert.doesNotMatch(second.prompt, /test-1|EARLY-FAILURE-1260/);
  assert.match(second.prompt, /test-2/);
});

test("#1260 question and revoked native publication do not advance the review boundary or mix parent and child", async t => {
  const state = createEvidenceState();
  const root = command(1, "shared-id", "parent", false);
  const child = command(2, "shared-id", "child", true, "child-1");
  root[1]!.sequence = 4;
  delete root[1]!.isError;
  state.events.push(root[0]!, ...child, root[1]!);
  const first = await createReviewerQuestionBundle({ ...input, question: "inspect the result", evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(first.dir));
  const { dir } = first;
  const { rows } = await readPass(dir, first.invocationDir);
  assert.equal((await currentHistory(dir)).reviewedSegments, 0);
  assert.deepEqual(rows.map(row => row.relatedSequence), [4, 3, 2, 1]);
  assert.equal(rows[3]?.outcome, "not reported");
  assert.equal(rows[2]?.childAgentId, "child-1");
  const manifest = await readFile(join(dir, "manifest.json"));
  state.events.push(...command(5, "later", "not-published".repeat(200), false));
  const stage = await stageNativeReviewBundle({ ...input, dir, reviewSequence: 2, evidence: buildEvidenceBundle(state, []) });
  stage.discard();
  assert.deepEqual(await readFile(join(dir, "manifest.json")), manifest);
  const second = await createReviewBundle({ ...input, dir, reviewSequence: 2, evidence: buildEvidenceBundle(state, []) });
  const published = await readPass(dir, second.invocationDir);
  assert.equal((await currentHistory(dir)).reviewedSegments, 0);
  assert.deepEqual(published.rows.map(row => row.sequence), [1, 2, 3, 4, 5, 6]);
});

test("#1260 repeated reviewer errors keep the unassessed failure in the retry overview", async t => {
  const state = createEvidenceState();
  state.events.push(...command(1, "check", "unassessed failure", true));
  const evidence = buildEvidenceBundle(state, []);
  const first = await createReviewBundle({ ...input, evidenceMethod: "tool-only", evidence });
  const { dir } = first;
  t.after(() => removeReviewBundle(dir));
  let pass = first;
  for (const reviewSequence of [2, 3, 4]) {
    const verdict = reviewSequence === 4 ? "pass" : "error";
    await writeFile(join(pass.invocationDir, "review-telemetry.json"), JSON.stringify({ reviewers: [{ verdict }] }));
    pass = await createReviewBundle({ ...input, evidenceMethod: "tool-only", dir, reviewSequence, evidence });
    const overview = await readFile(join(pass.invocationDir, "evidence.md"), "utf8");
    for (const text of [pass.prompt, overview]) assert.equal(text.includes("unassessed failure"), verdict === "error");
    assert.equal((await readPass(dir, pass.invocationDir)).rows.length, 2);
  }
});

test("#1260 a mid-exchange landing leaves earlier events retrievable after sync or cancellation", async t => {
  for (const cancel of [false, true]) {
    const state = createEvidenceState();
    const first = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(state, []) });
    const { dir } = first;
    t.after(() => removeReviewBundle(dir));
    const after = command(3, "after", "after landing", false);
    state.events.push(...command(1, "before", "failure before landing", true), ...after);
    const exchanges = [{ sequence: 1, startedAt: "start", endedAt: "end", workspaceChanges: [], sideEffectChanges: [],
      workspacePatch: "", sideEffectPatch: "", evidenceEvents: after, assistantSummaries: [], userRequests: [] }];
    const evidence = buildEvidenceBundle(state, []);
    if (cancel) {
      const canceled = await createReviewBundle({ ...input, dir, reviewSequence: 2, exchanges, evidence });
      await rm(canceled.invocationDir, { recursive: true });
      await mkdir(canceled.invocationDir);
      await writeFile(join(canceled.invocationDir, "CANCELED.md"), "Canceled");
    } else {
      await syncReviewWindowArtifacts({ dir, cwd: input.cwd, currentReviewSequence: 1, exchanges });
    }
    const retry = await createReviewBundle({ ...input, dir, reviewSequence: 3, exchanges, evidence });
    const { rows } = await readPass(dir, retry.invocationDir);
    assert.deepEqual(rows.map(event => event.sequence).sort(), [1, 2, 3, 4]);
    assert.match(retry.prompt, /failure before landing/);
    assert.match(retry.prompt, /after landing/);
  }
});

test("#1260 a restored exchange indexes late operations without changing the sealed exchange", async t => {
  for (const initiallyEmpty of [false, true]) for (const resync of [false, true]) {
    const state = createEvidenceState();
    const { dir } = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(state, []) });
    t.after(() => removeReviewBundle(dir));
    if (!initiallyEmpty) state.events.push(...command(1, "early", "original result", false));
    const exchange = { sequence: 1, startedAt: "start", endedAt: "end", workspaceChanges: [], sideEffectChanges: [],
      workspacePatch: "", sideEffectPatch: "", evidenceEvents: state.events, assistantSummaries: [], userRequests: [] };
    const sync = () => syncReviewWindowArtifacts({ dir, cwd: input.cwd, currentReviewSequence: 1, exchanges: [exchange] });
    await sync();
    const index = join(dir, "exchanges/0001/tool-events.json");
    const original = await readFile(index);
    const sealed = (await currentHistory(dir)).segments;

    // Cancellation after the sync restores the same active exchange sequence.
    const failure = "diagnostics ".repeat(250) + "final assertion failed";
    state.events.push(...command(state.events.length + 1, "late", failure, true));
    if (resync) {
      await sync();
      assert.deepEqual((await currentHistory(dir)).segments, sealed, "a no-review sync must not claim unwritten rows");
    }
    const retry = await createReviewBundle({ ...input, dir, reviewSequence: 2, exchanges: [exchange],
      evidence: buildEvidenceBundle(state, []) });
    const { history, rows } = await readPass(dir, retry.invocationDir);
    assert.deepEqual(rows.map(row => row.sequence), state.events.map(event => event.sequence));
    assert.equal(history.segments.at(-1)?.index, "reviews/0002/tool-events.json");
    assert.equal(await readFile(join(dir, rows.at(-1)!.detailPath!), "utf8"), failure);
    assert.deepEqual(await readFile(index), original);
  }
});

test("#1260 a canceled standalone pass does not hide its work or leave a broken index on retry", async t => {
  const state = createEvidenceState();
  state.events.push(...command(1, "before-cancel", "retry this failure", true));
  const first = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(first.dir));
  // recordCanceledInvocation replaces the invocation, including its private
  // index, with a tombstone. The durable source still owns these operations.
  await rm(first.invocationDir, { recursive: true });
  await mkdir(first.invocationDir);
  await writeFile(join(first.invocationDir, "CANCELED.md"), "Canceled");
  state.events.push(...command(3, "after-cancel", "rerun passed", false));
  const retry = await createReviewBundle({ ...input, dir: first.dir, reviewSequence: 2, evidence: buildEvidenceBundle(state, []) });
  const { history, rows } = await readPass(first.dir, retry.invocationDir);
  assert.deepEqual(history.segments.map(segment => segment.index), ["reviews/0002/tool-events.json"]);
  assert.deepEqual(rows.map(event => event.sequence), [1, 2, 3, 4]);
  assert.match(retry.prompt, /retry this failure/);
  assert.match(retry.prompt, /rerun passed/);
});

test("#1260 a result delivered after a question links back without changing what the question saw", async t => {
  const state = createEvidenceState();
  const [call, result] = command(1, "running", "later failure", true);
  state.events.push(call!);
  const first = await createReviewerQuestionBundle({ ...input, question: "check status", evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(first.dir));
  const before = await readPass(first.dir, first.invocationDir);
  assert.equal(before.rows[0]?.relatedSequence, undefined);
  state.events.push(result!);
  const next = await createReviewBundle({ ...input, dir: first.dir, reviewSequence: 2, evidence: buildEvidenceBundle(state, []) });
  const after = await readPass(first.dir, next.invocationDir);
  assert.deepEqual(after.rows.map(row => [row.sequence, row.relatedSequence]), [[1, undefined], [2, 1]]);
  assert.deepEqual(await readPass(first.dir, first.invocationDir), before);
});

test("#1260 a declined Codex approval is not indexed as a successful command", async t => {
  const state = createEvidenceState();
  const end = { stage: "end" as const, toolName: "bash", isError: false, result: { status: "declined" } };
  recordObservedToolEventEvidence({ ...end, state, cwd: input.cwd, selectedRoot: input.cwd, adapter: "codex-cli" });
  state.events.push({ ...projectObservedToolEvidence({ ...end, adapter: "codex-tui" }).event, sequence: state.nextSequence++ });
  const pass = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(pass.dir));
  const { rows } = await readPass(pass.dir, pass.invocationDir);
  assert.deepEqual(rows.map(row => row.outcome), ["declined", "declined"]);
  assert.ok(rows.every(row => !("isError" in row)), "one outcome per index row");
  assert.match(pass.prompt, /DECLINED/);
});

test("#1260 both review methods expose the same diagnostic through primary and worker tool indexes", async t => {
  const log = `start check\n${"progress\n".repeat(8000)}token=private-value\nFAIL: missing closing bracket`;
  const toolInput = { command: "npm run check" };
  const state = createEvidenceState();
  const pi = { state, cwd: input.cwd, toolName: "bash", observationId: "pi", toolInput };
  const piResult = { content: [{ type: "text", text: log }] };
  await recordToolCallEvidence({ ...pi, snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 1024 } });
  recordToolResultEvidence({ ...pi, result: piResult, isError: true });
  for (const adapter of ["claude-cli", "codex-tui"]) {
    const common = { adapter, toolName: "bash", observationId: adapter };
    for (const edge of [{ stage: "start", toolInput }, { stage: "end", result: log, isError: true }] as const) {
      const { event } = projectObservedToolEvidence({ ...common, ...edge });
      state.events.push({ ...event, sequence: state.nextSequence++ });
    }
  }
  for (const [adapter, result] of [["pi-model", piResult], ["claude-cli", log], ["codex-cli", { output: log, exitCode: 1 }]] as const) {
    const common = { state, cwd: input.cwd, selectedRoot: input.cwd, toolName: "bash", adapter, observationId: `worker-${adapter}`, toolInput };
    recordObservedToolEventEvidence({ ...common, stage: "start" });
    recordObservedToolEventEvidence({ ...common, stage: "end", result, isError: true });
  }
  const evidence = buildEvidenceBundle(state, []);
  assert.equal(evidence.requiresReview, false);
  for (const evidenceMethod of ["tool-only", "snapshot"] as const) {
    const pass = await createReviewBundle({ ...input, evidenceMethod, evidence });
    t.after(() => removeReviewBundle(pass.dir));
    const { rows } = await readPass(pass.dir, pass.invocationDir);
    assert.equal(rows.length, 12);
    assert.doesNotMatch(pass.prompt + pass.bundlePrompt, /missing closing bracket|private-value/);
    for (let index = 1; index < rows.length; index += 2) {
      const result = rows[index]!;
      assert.equal(result.outcome, "failure");
      assert.equal(result.relatedSequence, rows[index - 1]!.sequence);
      const detail = await readFile(join(pass.dir, result.detailPath!), "utf8");
      assert.match(detail, /start check.*characters \d+-\d+ of \d+ omitted.*FAIL: missing closing bracket/s);
      assert.doesNotMatch(detail, /private-value/);
    }
  }
});

test("#1400 published rows do not duplicate previews derivable from retained details", async t => {
  const state = createEvidenceState();
  const lanes = [
    { name: "pi", adapter: "pi", kind: "pi" },
    { name: "hosted-claude", adapter: "claude-cli", kind: "hosted" },
    { name: "hosted-codex", adapter: "codex-tui", kind: "hosted" },
    { name: "worker-pi", adapter: "pi-model", kind: "worker" },
    { name: "worker-claude", adapter: "claude-cli", kind: "worker" },
    { name: "worker-codex", adapter: "codex-cli", kind: "worker" },
  ] as const;
  const record = async (lane: (typeof lanes)[number], scenario: "json" | "whitespace", isError: boolean) => {
    const toolName = scenario === "json" ? "custom" : "bash";
    const toolInput = scenario === "json"
      ? { label: lane.name, nested: { value: 2 } }
      : { command: "printf 'first line\nsecond line'" };
    const reported = isError ? 1234 : 12345;
    const result = scenario === "json"
      ? { label: lane.name, requested: 12345, reported }
      : `requested 12345\nreported ${reported}`;
    const observationId = `${lane.name}-${scenario}-${isError ? "failure" : "success"}`;
    const common = { state, cwd: input.cwd, toolName, toolInput, observationId };
    if (lane.kind === "pi") {
      await recordToolCallEvidence({ ...common, snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 1024 } });
      recordToolResultEvidence({ ...common, result, isError });
      return;
    }
    if (lane.kind === "hosted") {
      for (const edge of [{ stage: "start", toolInput }, { stage: "end", result, isError }] as const) {
        const { event } = projectObservedToolEvidence({ adapter: lane.adapter, toolName, observationId, ...edge });
        state.events.push({ ...event, sequence: state.nextSequence++ });
      }
      return;
    }
    recordObservedToolEventEvidence({ ...common, selectedRoot: input.cwd, adapter: lane.adapter, stage: "start" });
    recordObservedToolEventEvidence({ ...common, selectedRoot: input.cwd, adapter: lane.adapter, stage: "end", result, isError });
  };
  for (const lane of lanes) for (const scenario of ["json", "whitespace"] as const) {
    await record(lane, scenario, true);
    await record(lane, scenario, false);
  }
  const evidence = buildEvidenceBundle(state, []);
  const expected = state.events.map(({ summary, detail }) => [summary, detail]);
  for (const evidenceMethod of ["tool-only", "snapshot"] as const) {
    const pass = await createReviewBundle({ ...input, evidenceMethod, evidence });
    t.after(() => removeReviewBundle(pass.dir));
    const { rows } = await readPass(pass.dir, pass.invocationDir);
    assert.equal(rows.length, lanes.length * 8);
    const recovered = readReviewerEvidence(pass.invocationDir);
    assert.deepEqual(recovered.events.map(({ summary, detail }) => [summary, detail]), expected);
    for (const lane of lanes) for (const scenario of ["json", "whitespace"] as const) {
      const pair = rows.filter(row => row.phase === "tool_result" && row.observationId?.startsWith(lane.name + "-" + scenario + "-"));
      assert.deepEqual(pair.map(row => row.outcome), ["failure", "success"], lane.name);
      const mode = scenario === "json" ? "json" : "text";
      assert.deepEqual(pair.map(row => row.summaryFrom), ["error:" + mode, mode], lane.name);
    }
  }
});

test("#1400 previews round-trip exactly without normalizing retained input or losing distinct summaries", async t => {
  const external = "a".repeat(769);
  const cases = [
    { summary: external, detail: external },
    { summary: "one two", detail: "one" + "\t".repeat(800) + "two\n" },
    { summary: '{"msg":"two  spaces"}', detail: '{\n  "msg": "two  spaces"\n}' },
    { summary: "error: " + external, detail: external },
    { summary: "error: build mismatch", detail: "requested 12345\nreported 1234\n" },
    { summary: "first", detail: "first\nlast diagnostic" },
    { summary: "[partial]", detail: "[partial\n" },
    { summary: "echo 'a  b'", detail: "echo 'a b'" },
    { summary: "not captured", detail: undefined },
  ];
  const state = createEvidenceState();
  for (const preview of cases) {
    state.events.push({ ...preview, sequence: state.nextSequence++, phase: "tool_result",
      toolName: "fixture", candidatePaths: [], riskSignals: [] });
  }
  const pass = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(state, []) });
  t.after(() => removeReviewBundle(pass.dir));
  const { rows } = await readPass(pass.dir, pass.invocationDir);
  assert.ok(rows[0]!.detailPath && rows[1]!.detailPath);
  assert.deepEqual(rows.slice(0, 4).map(row => row.summaryFrom), ["detail", "text", "json", "error:detail"]);
  assert.deepEqual(rows.slice(4).map(row => row.summary), cases.slice(4).map(row => row.summary));
  const recovered = readReviewerEvidence(pass.invocationDir);
  assert.deepEqual(recovered.events.map(({ summary, detail }) => [summary, detail]), cases.map(c => [c.summary, c.detail]));

  // UTF-8 replaces an unpaired surrogate in a file, but JSON can preserve
  // the original preview. It must not be derived from the changed text.
  const invalid = external + "\ud800";
  const separate = createEvidenceState();
  separate.events.push({ sequence: separate.nextSequence++, phase: "tool_result", toolName: "fixture",
    summary: invalid, detail: invalid, candidatePaths: [], riskSignals: [] });
  const lone = await createReviewBundle({ ...input, evidence: buildEvidenceBundle(separate, []) });
  t.after(() => removeReviewBundle(lone.dir));
  const [row] = (await readPass(lone.dir, lone.invocationDir)).rows;
  assert.ok(row?.detailPath);
  assert.equal(await readFile(join(lone.dir, row.detailPath), "utf8"), external + "\ufffd");
  assert.equal(row.summaryFrom, undefined);
  assert.equal(row.summary, invalid);
});
