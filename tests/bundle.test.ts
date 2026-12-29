import assert from "node:assert/strict";
import fs from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createReviewBundle, stageNativeReviewBundle, syncReviewWindowArtifacts } from "../src/bundle";
import { createPathSnapshot } from "../src/capture";
import type { EvidenceBundle } from "../src/evidence";
import type { ReviewExchangeContext } from "../src/state";

test("completed exchange artifacts are not rewritten during later synchronization", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-bundle-"));
  const exchange: ReviewExchangeContext = {
    sequence: 1,
    startedAt: "2026-08-04T00:00:00.000Z",
    endedAt: "2026-08-04T00:01:00.000Z",
    workspaceChanges: [],
    sideEffectChanges: [],
    workspacePatch: "first patch",
    sideEffectPatch: "",
    evidenceEvents: [undefined, false, true].map((isError, index) => ({
      sequence: index + 1, phase: "tool_result" as const, toolName: "bash", summary: "r", candidatePaths: [], riskSignals: [], isError,
    })),
    assistantSummaries: ["first summary"],
    userRequests: [{ sequence: 1, phase: "initial", text: "first request" }],
  };

  try {
    await syncReviewWindowArtifacts({ dir, cwd: dir, currentReviewSequence: 1, exchanges: [exchange] });
    const exchangeDir = join(dir, "exchanges", "0001");
    await access(join(exchangeDir, ".complete"));

    exchange.workspacePatch = "replacement patch";
    exchange.assistantSummaries = ["replacement summary"];
    await syncReviewWindowArtifacts({ dir, cwd: dir, currentReviewSequence: 2, exchanges: [exchange] });

    assert.equal(await readFile(join(exchangeDir, "submitted.patch"), "utf8"), "first patch");
    const index = JSON.parse(await readFile(join(exchangeDir, "tool-events.json"), "utf8"));
    assert.deepEqual(index.map((row: { outcome: string }) => row.outcome), ["not reported", "success", "failure"]);
    assert.equal(await readFile(join(exchangeDir, "assistant-summary.md"), "utf8"), "first summary");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("artifact publication keeps colliding sanitized paths distinct", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-bundle-collision-"));
  const evidence: EvidenceBundle = {
    events: [],
    toolObservabilityNotes: [],
    toolObservationsTruncated: false,
    reviewEvidenceNotes: [],
    reviewEvidenceNotesTruncated: false,
    toolObservationRevision: 0,
    requiresReview: false,
    finalAssistantSummaries: [],
    acceptedReviewerQuestions: [],
    changedCandidatePaths: [],
    candidates: [
      { path: "a+b", absolutePath: join(dir, "a+b"), sources: ["test"], baseline: "captured", baselineSnapshot: snapshot(join(dir, "a+b"), "plus") },
      { path: "a=b", absolutePath: join(dir, "a=b"), sources: ["test"], baseline: "captured", baselineSnapshot: snapshot(join(dir, "a=b"), "equals") },
    ],
  };
  try {
    const bundle = await createReviewBundle({
      dir,
      cwd: dir,
      request: "test",
      submittedChanges: [],
      patch: "",
      evidence,
    });
    const index = JSON.parse(await readFile(join(bundle.invocationDir, "artifacts", "index.json"), "utf8"));
    const paths = index.filter((entry: { kind: string }) => entry.kind === "evidence-baseline")
      .map((entry: { artifactPath: string }) => entry.artifactPath);
    assert.equal(new Set(paths).size, 2);
    const contents = await Promise.all(paths.map((path: string) => readFile(join(bundle.invocationDir, path), "utf8")));
    assert.deepEqual(contents.sort(), ["equals", "plus"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a captured empty evidence baseline is stored while a missing one stays omitted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-bundle-empty-baseline-"));
  const original = Buffer.from("first\r\nsecond \u00e9\n", "utf8");
  try {
    await writeFile(join(dir, "empty.txt"), "");
    await writeFile(join(dir, "nonempty.txt"), original);
    const candidates = await Promise.all(["empty.txt", "missing.txt", "nonempty.txt"].map(async (path) => {
      const baselineSnapshot = await createPathSnapshot(dir, path, { maxFileBytes: 1024, maxSnapshotBytes: 4096 });
      const baseline = baselineSnapshot.exists ? "captured" as const : "missing" as const;
      return { path, absolutePath: join(dir, path), sources: ["test"], baseline, baselineSnapshot };
    }));
    const evidence: EvidenceBundle = {
      events: [],
      toolObservabilityNotes: [],
      toolObservationsTruncated: false,
      reviewEvidenceNotes: [],
      reviewEvidenceNotesTruncated: false,
      toolObservationRevision: 0,
      requiresReview: false,
      finalAssistantSummaries: [],
      acceptedReviewerQuestions: [],
      changedCandidatePaths: [],
      candidates,
    };
    const bundle = await createReviewBundle({
      dir: join(dir, "bundle"), cwd: dir, request: "test", submittedChanges: [], patch: "", evidence,
    });
    const index = JSON.parse(await readFile(join(bundle.invocationDir, "artifacts", "index.json"), "utf8"));
    const [empty, missing, nonempty, ...rest] = index.filter((entry: { kind: string }) => entry.kind === "evidence-baseline");
    assert.deepEqual(rest, []);
    assert.deepEqual(missing, { kind: "evidence-baseline", path: "missing.txt", artifactPath: "", omitted: "missing" });
    for (const [row, path, bytes] of [[empty, "empty.txt", Buffer.alloc(0)], [nonempty, "nonempty.txt", original]] as const) {
      assert.equal(row.path, path);
      assert.equal(row.omitted, undefined);
      assert.notEqual(row.artifactPath, "");
      assert.deepEqual(await readFile(join(bundle.invocationDir, row.artifactPath)), bytes);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsafe native bundle rollback preserves the prior artifact for recovery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-publication-"));
  const dir = join(root, "bundle");
  const manifest = join(dir, "manifest.json");
  const input = { dir, cwd: root, request: "first request", submittedChanges: [], patch: "" };
  try {
    await createReviewBundle(input);
    const prior = await readFile(manifest, "utf8");
    const stage = await stageNativeReviewBundle({ ...input, request: "second request", reviewSequence: 2 });
    const renameSync = fs.renameSync;
    let backup: string | undefined;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === manifest) backup = String(to);
      if (String(to) === manifest) {
        throw new Error(String(from) === backup ? "fixture rollback refusal" : "fixture publication refusal");
      }
      renameSync(from, to);
    });
    try {
      assert.throws(stage.publish, (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /publication rollback failed; backups retained at/);
        assert.deepEqual(error.errors.map((cause) => cause.message), ["fixture publication refusal", "fixture rollback refusal"]);
        return true;
      });
    } finally {
      mock.mock.restore();
      stage.discard();
    }
    assert.ok(backup);
    assert.equal(await readFile(backup, "utf8"), prior, "discard must not delete the only prior copy");
    assert.match(dirname(backup), /\.publish-backups$/);
    assert.equal(JSON.parse(prior).toolHistory.publication, "reviews/0001");
    assert.equal(await readFile(join(dir, "reviews", "0001", "request.md"), "utf8"), input.request);
    await assert.rejects(access(join(dir, "reviews", "0002")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function snapshot(absolutePath: string, content: string) {
  return {
    relativePath: absolutePath,
    absolutePath,
    exists: true,
    size: content.length,
    mtimeMs: 0,
    sha256: "a".repeat(64),
    isBinary: false,
    content,
  };
}
