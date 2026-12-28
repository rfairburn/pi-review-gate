import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  captureObservedToolPathAfterStates,
  createEvidenceState,
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  MAX_OBSERVED_PATHS_PER_EVENT,
  recordAcceptedReviewerQuestion,
  recordObservedToolEventEvidence,
  recordReviewEvidenceNote,
  recordToolEventObservability,
  rememberFinalAssistantSummaryText,
  type EvidenceState,
} from "../src/evidence";
import {
  OBSERVED_TOOL_EVIDENCE_FILE,
  persistObservedToolEvidence,
  readObservedToolEvidence,
  restoreObservedToolEvidence,
} from "../src/execution/observed-evidence";
import type { InPlaceLifecycleInput, InPlaceLifecycleResult } from "../src/execution/inplace/contracts";
import { settleInPlace } from "../src/execution/inplace/settlement";
import { setDurableWriteFaultInjectionForTesting } from "../src/execution/durable-write";

test("corrupt persisted tool evidence blocks restoration even when optional", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-observed-evidence-"));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try {
    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify({
      version: 1,
      nextSequence: 2,
      externalObservationRevision: 0,
      toolObservationRevision: 0,
      events: [{ sequence: 1, phase: "tool_call" }],
      candidates: [],
      finalAssistantSummaries: [],
      acceptedReviewerQuestions: [],
      toolObservabilityNotes: [],
      toolObservationsTruncated: false,
      requiresReview: false,
    }), "utf8");

    for (const required of [false, true]) {
      await assert.rejects(
        restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace, { required }),
        /Persisted tool evidence could not be restored/,
      );
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("missing optional tool evidence remains compatible while a required basis fails closed", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-observed-evidence-missing-"));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try {
    await restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace);
    await assert.rejects(
      restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace, { required: true }),
      /Persisted tool evidence .* is missing/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a legacy external marker that points inside the selected root still fails closed", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-observed-scope-"));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  const inside = join(workspace, "inside.txt");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try {
    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify({
      version: 1,
      nextSequence: 1,
      events: [],
      candidates: [{ path: inside, absolutePath: inside, sources: ["legacy"], externalSideEffect: true }],
      finalAssistantSummaries: [],
      acceptedReviewerQuestions: [],
      toolObservabilityNotes: [],
      toolObservationsTruncated: false,
      requiresReview: true,
    }), "utf8");
    await assert.rejects(
      restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace),
      /malformed or out-of-scope/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("serializer output with truncation markers round-trips and remains valid for InPlace settlement", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-observed-roundtrip-"));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try {
    const state = createEvidenceState();
    rememberFinalAssistantSummaryText(state, "executor summary ".repeat(500));
    state.events.push({
      sequence: 1,
      phase: "tool_call",
      toolName: "w".repeat(250),
      adapter: "a".repeat(120),
      observationId: "o".repeat(250),
      summary: "s".repeat(1200),
      detail: `HEAD${"d".repeat(50_992)}TAIL`,
      candidatePaths: Array.from({ length: MAX_OBSERVED_PATHS_PER_EVENT + 2 }, () => "p".repeat(2100)),
      riskSignals: ["r".repeat(250)],
    });
    state.nextSequence = 2;
    recordToolEventObservability(state, "adapter", { mode: "unavailable", description: "u".repeat(2000) });
    recordReviewEvidenceNote(state, "n".repeat(2000));
    recordAcceptedReviewerQuestion(state, {
      question: "q".repeat(21_000),
      acceptedAnswer: "answer ".repeat(3000),
      acceptedAt: "t".repeat(120),
    });

    await persistObservedToolEvidence(state, artifacts);
    const persisted = await readObservedToolEvidence(artifacts);
    assert.ok(persisted.finalAssistantSummaries[0]?.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.events[0]?.toolName.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.events[0]?.summary.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    const detail = persisted.events[0]!.detail!;
    assert.ok(detail.length <= 50_000);
    assert.match(detail, /^HEADd+\n\[\.\.\. truncated: characters \d+-\d+ of 51000 omitted \.\.\.\]\nd+TAIL$/);
    assert.equal(persisted.events[0]?.candidatePaths.length, MAX_OBSERVED_PATHS_PER_EVENT);
    assert.ok(persisted.toolObservabilityNotes[0]?.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.reviewEvidenceNotes?.[0]?.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.acceptedReviewerQuestions[0]?.question.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.acceptedReviewerQuestions[0]?.acceptedAnswer.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(persisted.acceptedReviewerQuestions[0]?.acceptedAt.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.equal(persisted.toolObservationsTruncated, true);

    const restored = createEvidenceState();
    await restoreObservedToolEvidence(restored, artifacts, workspace, { required: true });
    assert.ok(restored.finalAssistantSummaries[0]?.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.equal(restored.events[0]?.detail, detail);
    assert.ok(restored.reviewEvidenceNotes?.[0]?.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.ok(restored.acceptedReviewerQuestions[0]?.acceptedAnswer.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER));
    assert.equal(restored.toolObservationsTruncated, true);

    const baseline = {
      workspaceRoot: workspace,
      mode: "non_git" as const,
      capturedAt: new Date().toISOString(),
      snapshot: { cwd: workspace, capturedAt: new Date().toISOString(), files: new Map(), omissions: [], omissionsTruncated: false },
    } as unknown as InPlaceLifecycleResult["baseline"];
    const result: InPlaceLifecycleResult = {
      status: "reviewed",
      taskId: "task-long-evidence",
      title: "long evidence",
      summary: "settled summary",
      adapter: "adapter",
      workspaceRoot: workspace,
      baseline,
      changedSinceLaunch: [],
      reviewCycles: [],
      artifactDir: artifacts,
      operationRecord: join(artifacts, "operation.json"),
    };
    const input = { taskId: result.taskId, task: {}, workspaceRoot: workspace, artifactDir: artifacts, config: {} } as unknown as InPlaceLifecycleInput;
    const settled = await settleInPlace(input, result);
    assert.equal(settled.status, "reviewed");
    assert.equal(JSON.parse(await readFile(join(artifacts, "result.json"), "utf8")).status, "reviewed");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a legacy version-1 external candidate restores and survives a continuation", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-observed-legacy-"));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  const external = join(scratch, "external.txt");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try {
    await writeFile(external, "legacy observed content\n", "utf8");
    const details = [" plain", " token=", " token=[REDAC"].map(suffix =>
      "x".repeat(50_000 - suffix.length) + suffix + EVIDENCE_TEXT_TRUNCATION_MARKER);
    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify({
      version: 1,
      nextSequence: 2 + details.length,
      externalObservationRevision: 1,
      events: [
        { sequence: 1, phase: "tool_call", toolName: "write", adapter: "codex-cli", summary: "write external file", candidatePaths: [external], riskSignals: [] },
        ...details.map((detail, index) => ({
          sequence: 2 + index, phase: "tool_result", toolName: "write", adapter: "codex-cli",
          summary: "old result", detail, candidatePaths: [], riskSignals: [],
        })),
      ],
      candidates: [{
        path: external,
        absolutePath: external,
        sources: ["write:path"],
        prestateUnverified: true,
        externalSideEffect: true,
      }],
      finalAssistantSummaries: [],
      acceptedReviewerQuestions: [],
      toolObservabilityNotes: [],
      toolObservationsTruncated: false,
      requiresReview: true,
    }), "utf8");

    const continued = createEvidenceState();
    await restoreObservedToolEvidence(continued, artifacts, workspace, { required: true });
    const legacyCandidate = [...continued.candidates.values()][0];
    assert.equal(legacyCandidate?.toolObserved, true, "legacy external candidates normalize to the canonical observed form");
    assert.equal(legacyCandidate?.externalSideEffect, true);

    recordObservedToolEventEvidence({
      state: continued,
      cwd: workspace,
      selectedRoot: workspace,
      adapter: "codex-cli",
      stage: "start",
      toolName: "write",
      toolInput: { path: external },
    });
    await captureObservedToolPathAfterStates(continued, workspace, { maxFileBytes: 1024 * 1024, maxSnapshotBytes: 1024 * 1024 });
    await persistObservedToolEvidence(continued, artifacts);

    const restoredAgain = createEvidenceState();
    await restoreObservedToolEvidence(restoredAgain, artifacts, workspace, { required: true });
    assert.equal(restoredAgain.events.length, 2 + details.length);
    assert.deepEqual(restoredAgain.events.slice(1, -1).map(event => event.detail), details,
      "accepted v1 details survive migration even if the cut split a redaction marker");
    assert.equal([...restoredAgain.candidates.values()][0]?.toolObserved, true);
    assert.equal([...restoredAgain.candidates.values()][0]?.externalSideEffect, true);
    assert.equal(restoredAgain.externalObservationRevision, 2);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("incremental checkpoints preserve ordered history beyond 200 events without rewriting segments", async () => {
  const { scratch, artifacts, workspace } = await makeObservedFixture("incremental");
  const snapshots = new Map<string, SegmentSnapshot>();
  let state = createEvidenceState();
  let total = 0;
  try {
    for (const batch of [70, 70, 70]) {
      for (let index = 0; index < batch; index += 1) {
        total += 1;
        appendTestEvent(state, total);
      }
      await persistObservedToolEvidence(state, artifacts);
      const marker = await readTestCheckpoint(artifacts);
      assert.equal(marker.version, 2);
      assert.equal("eventCount" in marker, false, "the event count is derived from segment references");
      assert.equal("eventWatermark" in marker, false, "the watermark is derived from segment references");
      assert.equal(marker.eventSegments.reduce((sum, reference) => sum + reference.count, 0), total);
      assert.equal(marker.eventSegments.at(-1)?.last ?? 0, total);
      assert.match(marker.eventSegmentsSha256, /^[a-f0-9]{64}$/);
      assert.equal("events" in marker, false, "the commit marker contains references, not a rewritten event payload");
      await assertSegmentsUnchanged(snapshots);
      for (const reference of marker.eventSegments) {
        const path = join(artifacts, reference.index);
        if (!snapshots.has(path)) {
          const info = await stat(path);
          snapshots.set(path, { raw: await readFile(path), ino: info.ino, mtimeMs: info.mtimeMs });
        }
      }

      const restored = createEvidenceState();
      await restoreObservedToolEvidence(restored, artifacts, workspace, { required: true });
      assert.equal(restored.events.length, total);
      assert.deepEqual(restored.events.map((event) => event.sequence), Array.from({ length: total }, (_, index) => index + 1));
      state = restored;
    }

    const hydrated = await readObservedToolEvidence(artifacts);
    assert.equal(hydrated.events.length, 210);
    assert.equal(hydrated.toolObservationsTruncated, false, "event count alone is not a truncation");
    assert.equal(hydrated.events[0]?.summary, "operation 1");
    assert.equal(hydrated.events.at(-1)?.summary, "operation 210");

    recordReviewEvidenceNote(state, "disclosure only; no new operation payload");
    state.toolObservationsTruncated = true;
    state.requiresReview = true;
    await persistObservedToolEvidence(state, artifacts);
    await assertSegmentsUnchanged(snapshots);
    const disclosed = await readObservedToolEvidence(artifacts);
    assert.equal(disclosed.events.length, 210);
    assert.equal(disclosed.toolObservationsTruncated, true);
    assert.equal(disclosed.requiresReview, true);
    assert.ok(disclosed.reviewEvidenceNotes?.includes("disclosure only; no new operation payload"));

    // A later writer cannot clear either sticky flag by supplying false values.
    state.toolObservationsTruncated = false;
    state.requiresReview = false;
    await persistObservedToolEvidence(state, artifacts);
    const sticky = await readObservedToolEvidence(artifacts);
    assert.equal(sticky.toolObservationsTruncated, true);
    assert.equal(sticky.requiresReview, true);
    assert.equal(sticky.events.length, 210);

    // Truncation disclosure must not make a torn reference list look valid.
    const torn = await readTestCheckpoint(artifacts);
    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify({
      ...torn,
      eventSegments: torn.eventSegments.slice(0, -1),
    }), "utf8");
    await assert.rejects(readObservedToolEvidence(artifacts), /invalid format|could not be read/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("missing, corrupt, and untrusted segments fail even for optional restore", async () => {
  const { scratch, artifacts, workspace } = await makeObservedFixture("segment-failure");
  const state = createEvidenceState();
  appendTestEvent(state, 1);
  appendTestEvent(state, 2);
  try {
    await persistObservedToolEvidence(state, artifacts);
    const marker = await readTestCheckpoint(artifacts);
    const reference = marker.eventSegments[0]!;
    const path = join(artifacts, reference.index);
    const original = await readFile(path);

    await rm(path);
    for (const required of [false, true]) {
      await assert.rejects(
        restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace, { required }),
        /Persisted tool evidence could not be restored/,
      );
    }

    await writeFile(path, "corrupt segment", "utf8");
    await assert.rejects(readObservedToolEvidence(artifacts), /corrupt or was replaced/);
    await writeFile(path, original);

    // A traversal reference must not be followed even when the outside file is
    // byte-for-byte the valid segment and its reference hash still matches.
    const outside = join(scratch, "outside.json");
    await writeFile(outside, original);
    const eventSegments = [{ ...reference, index: "../outside.json" }];
    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify({
      ...marker,
      eventSegments,
      eventSegmentsSha256: createHash("sha256").update(JSON.stringify(eventSegments), "utf8").digest("hex"),
    }), "utf8");
    await assert.rejects(readObservedToolEvidence(artifacts), /invalid format|could not be read/);
    await assert.rejects(
      restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace),
      /Persisted tool evidence could not be restored/,
    );

    await writeFile(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE), JSON.stringify(marker), "utf8");
    await rm(join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE));
    await assert.rejects(
      restoreObservedToolEvidence(createEvidenceState(), artifacts, workspace),
      /missing while event segments remain/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("marker failure rolls back the new segment and stale state cannot reuse the checkpoint", async () => {
  const { scratch, artifacts, workspace } = await makeObservedFixture("atomic");
  const state = createEvidenceState();
  appendTestEvent(state, 1);
  const markerPath = join(artifacts, OBSERVED_TOOL_EVIDENCE_FILE);
  try {
    await persistObservedToolEvidence(state, artifacts);
    const beforeMarker = await readFile(markerPath, "utf8");
    const incomplete = createEvidenceState();
    incomplete.nextSequence = state.nextSequence;
    await assert.rejects(
      persistObservedToolEvidence(incomplete, artifacts),
      /omits durable event sequence 1/,
    );
    appendTestEvent(state, 2);

    setDurableWriteFaultInjectionForTesting((stage, path) => {
      if (stage === "before_rename" && path === markerPath) throw new Error("injected marker failure");
    });
    try {
      await assert.rejects(persistObservedToolEvidence(state, artifacts), /injected marker failure/);
    } finally {
      setDurableWriteFaultInjectionForTesting(undefined);
    }

    assert.equal(await readFile(markerPath, "utf8"), beforeMarker);
    const afterFailure = await readObservedToolEvidence(artifacts);
    assert.deepEqual(afterFailure.events.map((event) => event.sequence), [1]);
    const names = await readdir(artifacts);
    assert.equal(names.filter((name) => name.startsWith("observed-tool-evidence-events-")).length, 1,
      "the unreferenced segment was cleaned up");

    const stale = createEvidenceState();
    await assert.rejects(persistObservedToolEvidence(stale, artifacts), /older than the durable checkpoint/);
    assert.equal(await readFile(markerPath, "utf8"), beforeMarker);

    await persistObservedToolEvidence(state, artifacts);
    const recovered = await readObservedToolEvidence(artifacts);
    assert.deepEqual(recovered.events.map((event) => event.sequence), [1, 2]);
    const restored = createEvidenceState();
    await restoreObservedToolEvidence(restored, artifacts, workspace, { required: true });
    assert.deepEqual(restored.events.map((event) => event.sequence), [1, 2]);
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
    await rm(scratch, { recursive: true, force: true });
  }
});

interface TestCheckpoint {
  version: number;
  events?: unknown;
  eventSegments: Array<{
    index: string;
    first: number;
    last: number;
    count: number;
    bytes: number;
    sha256: string;
  }>;
  eventSegmentsSha256: string;
  toolObservationsTruncated: boolean;
  requiresReview: boolean;
  reviewEvidenceNotes?: string[];
}

interface SegmentSnapshot {
  raw: Buffer;
  ino: number;
  mtimeMs: number;
}

async function makeObservedFixture(prefix: string): Promise<{ scratch: string; artifacts: string; workspace: string }> {
  const scratch = await mkdtemp(join(process.cwd(), `.pi-review-observed-${prefix}-`));
  const artifacts = join(scratch, "artifacts");
  const workspace = join(scratch, "workspace");
  await mkdir(artifacts, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return { scratch, artifacts, workspace };
}

function appendTestEvent(state: EvidenceState, sequence: number): void {
  state.events.push({
    sequence,
    phase: sequence % 2 === 1 ? "tool_call" : "tool_result",
    toolName: "bash",
    summary: `operation ${sequence}`,
    detail: `payload ${sequence}`,
    candidatePaths: [],
    riskSignals: [],
  });
  state.nextSequence = sequence + 1;
}

async function readTestCheckpoint(artifactDir: string): Promise<TestCheckpoint> {
  return JSON.parse(await readFile(join(artifactDir, OBSERVED_TOOL_EVIDENCE_FILE), "utf8")) as TestCheckpoint;
}

async function assertSegmentsUnchanged(snapshots: ReadonlyMap<string, SegmentSnapshot>): Promise<void> {
  for (const [path, before] of snapshots) {
    const after = await stat(path);
    assert.equal(after.ino, before.ino, `${path} was replaced`);
    assert.equal(after.mtimeMs, before.mtimeMs, `${path} was rewritten`);
    assert.deepEqual(await readFile(path), before.raw, `${path} payload changed`);
  }
}
