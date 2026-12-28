import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import {
  resolveReviewers,
  reviewerConfigFingerprint,
  reviewerDisplayLabel,
  type ExternalAgentConfig,
  type ReviewGateConfig,
} from "../src/config";
import { compareSnapshots, createWorkspaceSnapshot, type FileSnapshot, type WorkspaceSnapshot } from "../src/capture";
import { createEvidenceState, recordAcceptedReviewerQuestion, recordObservedToolEventEvidence, recordToolCallEvidence } from "../src/evidence";
import { collectPausedReviewExchange, runAskReviewer, runReview } from "../src/review";
import { SessionStateStore } from "../src/session-state";
import {
  beginAgentRun,
  checkpointReviewWindow,
  createState,
  freezeReviewWindowConfig,
  reconcileWindowReviewerSelection,
  recordReviewerFeedback,
  rememberUserRequest,
  setReviewWindowBaseline,
} from "../src/state";
import { agentCatalog, fakeNeedsChangesConfig } from "./helpers";

const baseConfig = fakeNeedsChangesConfig({ maxCorrectionCycles: 1 });

test("reviewerDisplayLabel shows models instead of encoded internal reviewer ids", () => {
  assert.equal(reviewerDisplayLabel({
    id: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ",
    adapter: "pi-model",
    model: "openai-codex/gpt-5.6-luna",
    thinkingLevel: "max",
  }), "openai-codex/gpt-5.6-luna (max)");
  assert.equal(reviewerDisplayLabel({
    id: "codex-luna",
    adapter: "codex-cli",
    model: "gpt-5.6-luna",
  }), "codex-luna [codex-cli/gpt-5.6-luna]");
});

test("runReview returns blocking findings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-review-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: baseConfig,
    });

    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.result?.findings[0]?.issue, "missing test");
    assert.equal(output.result?.findings[0]?.recommendation, "add coverage");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview removes its bundle when retainBundles is never", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-no-retain-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: baseConfig,
    });

    assert.equal(output.bundleRetained, false);
    await assert.rejects(access(output.bundleDir ?? ""), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview skips reviewer when no files changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-review-empty-"));
  try {
    await writeFile(join(dir, "index.ts"), "same\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: baseConfig,
    });

    assert.equal(output.changed, false);
    assert.equal(output.result, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview invokes a reviewer for external evidence on an unchanged observation exchange", async () => {
  const scratch = await mkdtemp(join(process.cwd(), ".pi-review-external-evidence-"));
  const workspace = join(scratch, "workspace");
  const externalPath = join(scratch, "outside-write.txt");
  const reviewerPrompt = join(scratch, "reviewer-prompt.txt");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(externalPath, "outside-root write\n", "utf8");
    const before = await createWorkspaceSnapshot(workspace, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    const evidence = createEvidenceState();
    recordObservedToolEventEvidence({
      state: evidence,
      cwd: workspace,
      selectedRoot: workspace,
      adapter: "pi-model",
      stage: "end",
      toolName: "write",
      toolInput: { path: externalPath },
      result: "wrote outside file",
    });
    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    state.reviewWindow!.activeExchange!.reviewResponseMode = "observation";
    const config: ReviewGateConfig = {
      ...baseConfig,
      externalAgents: {
        "external-evidence": {
          adapter: "generic-cli",
          command: process.execPath,
          args: [],
          review: {
            args: ["-e", [
              "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>prompt+=c);",
              `process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(reviewerPrompt)},prompt);process.stdout.write(JSON.stringify({verdict:'pass',summary:'external evidence reviewed',findings:[]}));});`,
            ].join("\n")],
            timeoutMs: 15_000,
          },
        },
      },
      review: { activeReviewers: [{ source: "external", id: "external-evidence" }] },
    };
    const output = await runReview({
      cwd: workspace,
      request: "review the observed outside-root write",
      before,
      config,
      evidence,
      window: state.reviewWindow,
    });
    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.noReviewReason, undefined);
    assert.ok((await readFile(reviewerPrompt, "utf8")).includes(externalPath));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("runReview's qualifyingToolActivity replaces the evidence-derived new-call fact", async () => {
  // #736: a caller that records no tool evidence of its own (the native
  // automatic-review lane) supplies the qualifying-call fact directly. Absent,
  // the automatic Primary check stays the evidence-derived one Pi relies on —
  // the same default the `#461` lifecycle tests exercise.
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-qualifying-activity-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const run = async (qualifyingToolActivity: boolean | undefined, recordQualifyingCall: boolean) => {
      const state = createState();
      beginAgentRun(state);
      setReviewWindowBaseline(state, before);
      const window = state.reviewWindow!;
      if (recordQualifyingCall) {
        await recordToolCallEvidence({
          state: window.evidence,
          cwd: dir,
          toolName: "write",
          toolInput: { path: join(dir, "index.ts") },
          snapshotOptions: { maxFileBytes: baseConfig.maxFileBytes, maxSnapshotBytes: baseConfig.maxSnapshotBytes },
          exchangeSequence: window.activeExchange!.sequence,
        });
      }
      return runReview({
        cwd: dir,
        request: "change index",
        before,
        config: baseConfig,
        evidence: window.evidence,
        window,
        requireNewToolActivity: true,
        ...(qualifyingToolActivity === undefined ? {} : { qualifyingToolActivity }),
      });
    };

    // Absent: the evidence decides, exactly as for Pi's automatic Primary run.
    const evidenceOnly = await run(undefined, false);
    assert.equal(evidenceOnly.noReviewReason, "no_new_tool_activity", "no recorded call is no review");
    const evidenceCall = await run(undefined, true);
    assert.equal(evidenceCall.result?.verdict, "needs_changes", "a recorded qualifying call still reviews");

    // Present: the caller's fact decides in BOTH directions.
    const callerSaysYes = await run(true, false);
    assert.equal(callerSaysYes.result?.verdict, "needs_changes", "the caller's fact reviews what the evidence cannot see");
    const callerSaysNo = await run(false, true);
    assert.equal(callerSaysNo.noReviewReason, "no_new_tool_activity", "the caller's fact overrides a recorded call");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("#754 runReview automatic snapshot Primary: an actual exchange delta with any tool activity or a positive write qualifies; reads, idle deltas and a bare activity fact do not", async () => {
  // Positive write detection only. A read is never a write, but an actual new
  // workspace delta in a tool-active exchange qualifies independently under
  // snapshot evidence. A delta without tool activity keeps the idle gate, and
  // a known write qualifies even when it left the workspace unchanged.
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-754-positive-"));
  try {
    const file = join(dir, "index.ts");
    const snapshotOptions = { maxFileBytes: baseConfig.maxFileBytes, maxSnapshotBytes: baseConfig.maxSnapshotBytes };
    const run = async (input: {
      tool?: "read" | "write";
      delta: boolean;
      qualifyingToolActivity?: boolean;
    }) => {
      await writeFile(file, "before\n", "utf8");
      const before = await createWorkspaceSnapshot(dir, snapshotOptions);
      const state = createState();
      beginAgentRun(state);
      setReviewWindowBaseline(state, before);
      const window = state.reviewWindow!;
      if (input.tool !== undefined) {
        await recordToolCallEvidence({
          state: window.evidence,
          cwd: dir,
          toolName: input.tool,
          toolInput: input.tool === "write" ? { path: file, content: "before\n" } : { path: file },
          snapshotOptions,
          exchangeSequence: window.activeExchange!.sequence,
        });
      }
      // A known write of identical content leaves the workspace unchanged.
      if (input.tool === "write") await writeFile(file, "before\n", "utf8");
      if (input.delta) await writeFile(file, "after\n", "utf8");
      return runReview({
        cwd: dir,
        request: "change index",
        before,
        config: baseConfig,
        evidence: window.evidence,
        window,
        requireNewToolActivity: true,
        ...(input.qualifyingToolActivity === undefined ? {} : { qualifyingToolActivity: input.qualifyingToolActivity }),
      });
    };

    // Evidence-derived (Pi) activity.
    const readWithDelta = await run({ tool: "read", delta: true });
    assert.equal(readWithDelta.result?.verdict, "needs_changes", "a read in a turn with an actual delta is reviewed");
    const readWithoutDelta = await run({ tool: "read", delta: false });
    assert.equal(readWithoutDelta.result, undefined, "a read alone is not a write");
    assert.equal(readWithoutDelta.noReviewReason, "no_initial_changes");
    const idleDelta = await run({ delta: true });
    assert.equal(idleDelta.result, undefined, "a delta without tool activity never starts a review");
    assert.equal(idleDelta.noReviewReason, "no_new_tool_activity");
    const unchangedWrite = await run({ tool: "write", delta: false });
    assert.equal(unchangedWrite.changed, true);
    assert.equal(unchangedWrite.result?.verdict, "needs_changes", "a known write is reviewed even when unchanged");

    // Caller-supplied activity (native lane): the fact means only that tools
    // were active; it needs an actual delta or a positive observation.
    const activeWithoutDelta = await run({ delta: false, qualifyingToolActivity: true });
    assert.equal(activeWithoutDelta.result, undefined, "bare activity without delta or positive write is not a review");
    const activeReadWithoutDelta = await run({ tool: "read", delta: false, qualifyingToolActivity: true });
    assert.equal(activeReadWithoutDelta.result, undefined, "a reported read without delta is not a review");
    const activeWithDelta = await run({ delta: true, qualifyingToolActivity: true });
    assert.equal(activeWithDelta.result?.verdict, "needs_changes", "activity with an actual delta is reviewed");
    const activePositiveUnchanged = await run({ tool: "write", delta: false, qualifyingToolActivity: true });
    assert.equal(activePositiveUnchanged.result?.verdict, "needs_changes", "activity with a positive write is reviewed unchanged");
    const inactiveWithDelta = await run({ tool: "write", delta: true, qualifyingToolActivity: false });
    assert.equal(inactiveWithDelta.noReviewReason, "no_new_tool_activity", "no reported activity keeps the idle gate");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview uses an OR gate and preserves individual blocking finding identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-reviewers-"));
  const markerA = join(tmpdir(), `pi-review-gate-reviewer-a-${process.pid}-${Date.now()}`);
  const markerB = join(tmpdir(), `pi-review-gate-reviewer-b-${process.pid}-${Date.now()}`);
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: agentCatalog(
blockingReviewer("alpha", markerA, markerB, "alpha finding", "fix alpha"),
blockingReviewer("beta", markerB, markerA, "beta finding", "fix beta")
      ),
review: { activeReviewers: [
        { source: "external", id: "alpha" },
        { source: "external", id: "beta" }
      ] },
    };

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
    });

    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.result?.summary, "2 needs_changes");
    assert.equal(output.result?.guidance, undefined);
    assert.deepEqual(output.result?.findings.map((finding) => finding.reviewerId), ["alpha", "beta"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(markerA, { force: true });
    await rm(markerB, { force: true });
  }
});

test("multi-review aggregation treats pass plus infrastructure error as pass with warnings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-partial-review-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: agentCatalog(
jsonReviewer("passing", "{verdict:'pass',summary:'logic is sound',findings:[]}"),
exitReviewer("offline")
      ),
review: { activeReviewers: [
        { source: "external", id: "passing" },
        { source: "external", id: "offline" }
      ] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.result?.error, "partial_reviewer_error");
    assert.equal(output.result?.summary, "1 pass, 1 error");
    assert.deepEqual(output.reviewerResults?.map((result) => result.verdict), ["pass", "error"]);
    assert.equal(output.reviewerResults?.[1]?.telemetry?.sessionResumed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const activity of ["queued generator", "steered generator", "response write", "unanswered response write", "settled response write", "settled unanswered response write"] as const) {
  test(`#1211 a checkpoint advance cannot hide work (${activity})`, async () => {
    const queued = activity === "queued generator";
    const write = activity.endsWith("write");
    const cwd = await mkdtemp(join(tmpdir(), "review-advanced-attribution-"));
    try {
      const file = join(cwd, "index.ts");
      const snapshotOptions = { maxFileBytes: baseConfig.maxFileBytes, maxSnapshotBytes: baseConfig.maxSnapshotBytes };
      await writeFile(file, "reviewed\n");
      const before = await createWorkspaceSnapshot(cwd, snapshotOptions);
      const state = createState();
      setReviewWindowBaseline(state, before);
      const window = state.reviewWindow!;
      recordReviewerFeedback(state, { source: "automatic", disposition: "sent_for_observation",
        result: { reviewerId: "first", verdict: "pass", summary: "passed", findings: [] } });
      if (queued) rememberUserRequest(state, "run generator");
      beginAgentRun(state);
      const active = window.activeExchange!;
      if (queued) checkpointReviewWindow(state, before);
      else if (!write) {
        active.discoveryActivity = true;
        rememberUserRequest(state, "run generator");
      }
      await recordToolCallEvidence({ state: window.evidence, cwd, toolName: write ? "write" : "bash",
        toolInput: write ? { path: file, content: "generated\n" } : { command: "fixture-generator" },
        exchangeSequence: active.sequence, snapshotOptions });
      if (!activity.includes("unanswered")) await writeFile(file, "generated\n");
      // An unrelated landing advances the offsets but leaves this path unabsorbed.
      if (!queued) checkpointReviewWindow(state, before);
      if (!activity.startsWith("settled")) rememberUserRequest(state, "chat");
      const output = await runReview({ cwd, before, window, evidence: window.evidence, request: "review", config: baseConfig,
        requireNewToolActivity: true });
      assert.equal(output.result?.verdict, "needs_changes", output.noReviewReason);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

for (const source of ["recorded", "reported"] as const) {
  test(`#1211 ${source} activity: a read cannot claim an idle delta; an unreviewed tool-active delta survives retry`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-delta-attribution-"));
    try {
      const file = join(cwd, "index.ts");
      const snapshotOptions = { maxFileBytes: baseConfig.maxFileBytes, maxSnapshotBytes: baseConfig.maxSnapshotBytes };
      await writeFile(file, "before\n");
      const before = await createWorkspaceSnapshot(cwd, snapshotOptions);
      const state = createState();
      const settle = async (read: boolean, abort = false) => {
        beginAgentRun(state);
        setReviewWindowBaseline(state, before);
        const window = state.reviewWindow!;
        if (read && source === "recorded") await recordToolCallEvidence({
          state: window.evidence, cwd, toolName: "read", toolInput: { path: file }, snapshotOptions,
          exchangeSequence: window.activeExchange!.sequence,
        });
        const controller = new AbortController();
        return runReview({ cwd, before, window, evidence: window.evidence, request: "inspect", config: baseConfig,
          requireNewToolActivity: true, signal: controller.signal,
          ...(source === "reported" ? { qualifyingToolActivity: read } : {}),
          onInvocationPrepared: () => { if (abort) controller.abort(); },
        });
      };
      await writeFile(file, "idle drift\n");
      assert.equal((await settle(false)).noReviewReason, "no_new_tool_activity");
      assert.equal((await settle(true)).noReviewReason, "no_new_tool_activity", "the idle change was already visible");
      await writeFile(file, "new delta\n");
      assert.equal((await settle(true, true)).result?.error, "aborted");
      assert.equal(state.reviewWindow!.reviewHistory.length, 0);
      assert.equal((await settle(false)).result?.verdict, "needs_changes", "an aborted assessment did not spend the new delta");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("parallel reviewers cannot inspect in-flight sibling outputs or runtime sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-reviewer-isolation-"));
  let bundleDir: string | undefined;
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const reviewer = (id: "fast" | "slow") => ({
      id,
      adapter: "generic-cli" as const,
      command: process.execPath,
      args: [],
      review: {
        args: ["-e", [
          "const fs=require('node:fs');const path=require('node:path');",
          `const id=${JSON.stringify(id)};`,
          "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{",
          "const sibling=path.join(process.env.PI_REVIEW_GATE_BUNDLE_DIR,'reviews','0001','reviewers','fast');",
          "const exposed=id==='slow'&&fs.existsSync(sibling);",
          "process.stdout.write(JSON.stringify({verdict:'pass',summary:exposed?'sibling exposed':'reviewer isolated',findings:[]}));",
          "},id==='slow'?150:0));",
        ].join("")],
        timeoutMs: 15000,
      },
    });
    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: {
...baseConfig,
retainBundles: "always",
externalAgents: agentCatalog(
reviewer("fast"),
reviewer("slow")
        ),
review: { activeReviewers: [
          { source: "external", id: "fast" },
          { source: "external", id: "slow" }
        ] },
      },
    });
    bundleDir = output.bundleDir;

    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.reviewerResults?.[1]?.summary, "reviewer isolated");
    await access(join(output.bundleDir!, "reviews", "0001", "reviewers", "fast", "parsed-result.json"));
    await access(join(output.bundleDir!, "reviews", "0001", "reviewers", "slow", "parsed-result.json"));
    await assert.rejects(access(join(output.bundleDir!, "sessions")), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
  }
});

test("multi-review aggregation keeps needs_changes authoritative despite pass or error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-blocking-mixed-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: agentCatalog(
jsonReviewer("passing", "{verdict:'pass',summary:'looks good',findings:[]}"),
jsonReviewer("blocking", "{verdict:'needs_changes',summary:'bug remains',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'wrong branch',recommendation:'fix branch'}]}"),
exitReviewer("offline")
      ),
review: { activeReviewers: [
        { source: "external", id: "passing" },
        { source: "external", id: "blocking" },
        { source: "external", id: "offline" }
      ] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.result?.error, "partial_reviewer_error");
    assert.equal(output.result?.findings[0]?.reviewerId, "blocking");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-review aggregation returns error when no reviewer completes a usable review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-all-review-errors-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: agentCatalog(
exitReviewer("offline-a"),
exitReviewer("offline-b")
      ),
review: { activeReviewers: [
        { source: "external", id: "offline-a" },
        { source: "external", id: "offline-b" }
      ] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    assert.equal(output.result?.verdict, "error");
    assert.equal(output.result?.summary, "2 error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stale enabled reviewer id produces a bounded outcome while resolvable reviewers run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-stale-id-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: agentCatalog(
jsonReviewer("ok", "{verdict:'pass',summary:'healthy reviewer ran',findings:[]}")
      ),
review: { activeReviewers: [
        { source: "external", id: "ok" },
        { source: "external", id: "gone" }
      ] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    // Documented policy: at least one completed pass with another unresolved
    // selection passes with warnings; the stale selection stays visible.
    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.result?.error, "partial_reviewer_error");
    assert.deepEqual(
      output.reviewerResults?.map((result) => ({ reviewerId: result.reviewerId, verdict: result.verdict })),
      [
        { reviewerId: "ok", verdict: "pass" },
        { reviewerId: "external:gone", verdict: "error" },
      ],
    );
    assert.equal(output.reviewerResults?.[1]?.error, "reviewer_unavailable");
    assert.match(output.reviewerResults?.[1]?.summary ?? "", /not available in the current configuration/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("same-id reviewer replacement keeps the original configuration fingerprint on historical results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-same-id-replace-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const secret = "top-secret-value-123";
    const originalScript = "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'healthy reviewer ran',findings:[]})))";
    const configA: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", originalScript],
      env: { REVIEW_GATE_TEST_SECRET: secret },
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "one" }
      ] },
    };

    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const frozenA = freezeReviewWindowConfig(state, configA);

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: frozenA,
      window: state.reviewWindow,
    });

    assert.equal(output.result?.verdict, "pass");
    const ranResult = output.reviewerResults?.[0];
    assert.ok(ranResult);
    // Gate-owned identity is stamped from the actual invocation configuration.
    assert.equal(ranResult.reviewerAdapter, "generic-cli");
    assert.match(ranResult.reviewerConfigFingerprint ?? "", /^[0-9a-f]{64}$/);

    // The settings are replaced in-session: same id, different command/args.
    const configB: ReviewGateConfig = {
...configA,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: "/usr/bin/env",
    args: [],
    review: {
      args: ["node", "-e", "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'replacement ran',findings:[]})))"],
      timeoutMs: 20000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "one" }
      ] },
    };
    assert.notEqual(reviewerConfigFingerprint(resolveReviewers(configB).reviewers[0]), ranResult.reviewerConfigFingerprint);
    assert.equal(reconcileWindowReviewerSelection(state.reviewWindow!, configB), true);

    // Record the completed pass in history (as recordReviewTransmissionPass does) and
    // add a superseded-format entry that never carried any identity metadata.
    recordReviewerFeedback(state, {
      result: output.result!,
      reviewerResults: output.reviewerResults,
      source: "automatic",
      disposition: "sent_for_observation",
      displayLabels: output.reviewerDisplayLabels,
    });
    state.reviewWindow!.reviewHistory.push({
      sequence: 0,
      source: "manual",
      disposition: "sent_for_observation",
      verdict: "pass",
      reviewerResults: [{ reviewerId: "one", verdict: "pass", summary: "legacy entry", findings: [] }],
    });

    // Persist with the current (replaced) configuration, as production saves do.
    const sessionFile = join(dir, "conversation.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const store = new SessionStateStore({ sessionId: "conversation-a", sessionFile, cwd: dir });
    await store.save(state, { waveRoots: [], bundles: [] }, state.reviewWindow!.reviewConfig!);

    const restored = await store.restore(dir);
    assert.ok(restored);
    const history = restored.state.reviewWindow?.reviewHistory ?? [];
    const legacy = history.find((entry) => entry.sequence === 0)?.reviewerResults[0];
    const stamped = history.find((entry) => entry.sequence !== 0)?.reviewerResults[0];
    assert.equal(stamped?.reviewerId, "one");
    // The old configuration's fingerprint stays attributed after reload even
    // though the current settings no longer match it.
    assert.equal(stamped?.reviewerAdapter, "generic-cli");
    assert.equal(stamped?.reviewerConfigFingerprint, ranResult.reviewerConfigFingerprint);
    assert.notEqual(stamped?.reviewerConfigFingerprint, reviewerConfigFingerprint(resolveReviewers(configB).reviewers[0]));
    // Legacy entries are not relabeled or backfilled from the current config.
    assert.equal(legacy?.displayLabel, undefined);
    assert.equal(legacy?.reviewerAdapter, undefined);
    assert.equal(legacy?.reviewerConfigFingerprint, undefined);

    // No configuration secret or raw command material leaks into persisted
    // result metadata: only the one-way fingerprint crosses the boundary.
    const sidecar = await readFile(store.path, "utf8");
    assert.doesNotMatch(sidecar, new RegExp(secret));
    assert.doesNotMatch(sidecar, /REVIEW_GATE_TEST_SECRET/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a review with only unresolvable selections errors without invoking any reviewer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-all-stale-"));
  const okInvocations = join(dir, "ok-invocations.txt");
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
retainBundles: "always",
externalAgents: {
  "ok": {
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const p=${JSON.stringify(okInvocations)};`,
          "fs.writeFileSync(p,'ran');",
          "process.stdin.resume();",
          "process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'must not run',findings:[]})))",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "gone" }
      ] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    // Fail closed: zero usable reviewers never becomes a pass.
    assert.equal(output.result?.verdict, "error");
    assert.deepEqual(
      output.reviewerResults?.map((result) => ({ reviewerId: result.reviewerId, verdict: result.verdict })),
      [{ reviewerId: "external:gone", verdict: "error" }],
    );
    assert.equal(output.reviewerResults?.[0]?.error, "reviewer_unavailable");
    assert.equal(await readFile(okInvocations, "utf8").catch(() => "absent"), "absent");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a duplicate enabled reviewer id runs once instead of blocking the whole review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-duplicate-id-"));
  const invocations = join(dir, "codex-invocations.txt");
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const counting = jsonReviewer("codex", "{verdict:'pass',summary:'ran once',findings:[]}");
    const config: ReviewGateConfig = {
      ...baseConfig,
      retainBundles: "always",
      externalAgents: {
        [counting.id]: {
          ...counting,
          review: {
            ...counting.review!,
            args: [
              "-e",
              [
                "const fs=require('node:fs');",
                `const p=${JSON.stringify(invocations)};`,
                "fs.writeFileSync(p,String((Number(fs.existsSync(p)?fs.readFileSync(p,'utf8'):0))+1));",
                counting.review!.args![1],
              ].join(""),
            ],
          },
        },
      },
      review: { activeReviewers: [{ source: "external", id: "codex" }, { source: "external", id: "codex" }] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.reviewerResults?.length, 1);
    assert.equal(await readFile(invocations, "utf8"), "1", "a duplicated selection must not run twice");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a review with zero configured reviewers keeps the bounded configuration error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-zero-configured-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
      review: { activeReviewers: [] },
    };

    const output = await runReview({ cwd: dir, request: "change index", before, config });

    assert.equal(output.changed, true);
    assert.equal(output.result, undefined);
    assert.equal(output.error, "No reviewers configured.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted multi-review is atomic, records a tombstone, and later passes start fresh reviewer sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-atomic-abort-"));
  const fastCompleted = join(tmpdir(), `pi-review-gate-fast-completed-${process.pid}-${Date.now()}`);
  let bundleDir: string | undefined;
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    const state = createState();
    rememberUserRequest(state, "change index");
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const window = state.reviewWindow!;
    window.reviewerSessions.set("fast", { adapter: "codex-cli", id: "previous-fast-session" });
    window.reviewerSessions.set("slow", { adapter: "codex-cli", id: "previous-slow-session" });
    await writeFile(join(dir, "index.ts"), "first change\n", "utf8");

    const reviewer = (id: "fast" | "slow") => ({
      id,
      adapter: "generic-cli" as const,
      command: process.execPath,
      args: [],
      review: {
        args: [
          "-e",
          [
            "const fs=require('node:fs');",
            "const path=require('node:path');",
            `const id=${JSON.stringify(id)};`,
            `const fastCompleted=${JSON.stringify(fastCompleted)};`,
            "const canceled=path.join(process.env.PI_REVIEW_GATE_BUNDLE_DIR,'reviews','0001','CANCELED.md');",
            "let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{",
            "if(fs.existsSync(canceled)){process.stdout.write(JSON.stringify({verdict:'pass',summary:id+' resumed after canceled sequence',findings:[]}));return;}",
            "if(id==='fast'){fs.writeFileSync(fastCompleted,'done');process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'partial result must be discarded',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'discard me',recommendation:'do not transmit partial results'}]}));return;}",
            "const wait=setInterval(()=>{if(fs.existsSync(fastCompleted)){clearInterval(wait);setInterval(()=>{},1000);}},5);",
            "});",
          ].join(""),
        ],
        timeoutMs: 15000,
      },
    });
    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: agentCatalog(
reviewer("fast"),
reviewer("slow")
      ),
review: { activeReviewers: [
        { source: "external", id: "fast" },
        { source: "external", id: "slow" }
      ] },
    };
    const controller = new AbortController();
    const pending = runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
      window,
      signal: controller.signal,
    });
    await waitForPath(fastCompleted);
    controller.abort("escape");
    const aborted = await pending;
    bundleDir = aborted.bundleDir;

    assert.equal(aborted.result?.error, "aborted");
    assert.equal(aborted.reviewerResults, undefined);
    assert.equal(window.nextReviewSequence, 2);
    assert.deepEqual(Object.fromEntries(window.reviewerSessions), {
      fast: { adapter: "codex-cli", id: "previous-fast-session" },
      slow: { adapter: "codex-cli", id: "previous-slow-session" },
    });
    const canceledDir = join(aborted.bundleDir!, "reviews", "0001");
    assert.match(
      await readFile(join(canceledDir, "CANCELED.md"), "utf8"),
      /A review would have been run here but was canceled by the user\./,
    );
    const canceled = JSON.parse(await readFile(join(canceledDir, "canceled.json"), "utf8"));
    assert.equal(canceled.reviewSequence, 1);
    assert.equal(canceled.canceledBy, "user");
    await assert.rejects(access(join(canceledDir, "reviewer-results.json")), /ENOENT/);
    await assert.rejects(access(join(canceledDir, "reviewers", "fast", "parsed-result.json")), /ENOENT/);

    const nextExchangeBaseline = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    beginAgentRun(state);
    setReviewWindowBaseline(state, nextExchangeBaseline);
    await writeFile(join(dir, "index.ts"), "second change\n", "utf8");
    const resumed = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
      window,
    });

    assert.equal(resumed.reviewSequence, 2);
    assert.equal(resumed.result?.verdict, "pass");
    assert.equal(resumed.reviewerResults?.length, 2);
    assert.equal(window.nextReviewSequence, 3);
    assert.deepEqual(Object.fromEntries(window.reviewerSessions), {});
    assert.match(
      await readFile(join(aborted.bundleDir!, "REVIEW.md"), "utf8"),
      /CANCELED\.md.*cancellation tombstone/,
    );
    assert.match(
      await readFile(join(aborted.bundleDir!, "reviews", "0002", "reviewers", "fast", "parsed-result.json"), "utf8"),
      /resumed after canceled sequence/,
    );
    assert.match(
      await readFile(join(aborted.bundleDir!, "reviews", "0002", "reviewers", "slow", "parsed-result.json"), "utf8"),
      /resumed after canceled sequence/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(fastCompleted, { force: true });
    if (bundleDir) {
      await rm(bundleDir, { recursive: true, force: true });
    }
  }
});

test("runReview retains on any reviewer error even when another reviewer requests changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-retain-partial-error-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: {
...baseConfig,
retainBundles: "on-failure",
externalAgents: agentCatalog(
jsonReviewer("blocking", "{verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:null,issue:'missing test',recommendation:'add coverage'}]}"),
jsonReviewer("bad-json", "{verdict:'maybe',summary:'invalid verdict',findings:[]}")
        ),
review: { activeReviewers: [
          { source: "external", id: "blocking" },
          { source: "external", id: "bad-json" }
        ] },
      },
    });

    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.result?.error, "partial_reviewer_error");
    assert.equal(output.bundleRetained, true);
    await access(join(output.bundleDir ?? "", "reviews", "0001", "reviewers", "bad-json", "raw-output.txt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview writes changed file artifacts into retained bundles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-artifacts-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: {
        ...baseConfig,
        retainBundles: "always",
        externalAgents: agentCatalog(jsonReviewer("passing", "{verdict:'pass',summary:'ok',findings:[]}")),
        review: { activeReviewers: [{ source: "external", id: "passing" }] },
      },
    });

    assert.equal(output.bundleRetained, true);
    const artifactRoot = join(output.bundleDir ?? "", "reviews", "0001", "artifacts");
    const artifactIndex = JSON.parse(await readFile(join(artifactRoot, "index.json"), "utf8")) as Array<{
      kind: string;
      artifactPath: string;
    }>;
    const beforeArtifact = artifactIndex.find((entry) => entry.kind === "submitted-before")?.artifactPath;
    const afterArtifact = artifactIndex.find((entry) => entry.kind === "submitted-after")?.artifactPath;
    assert.ok(beforeArtifact);
    assert.ok(afterArtifact);
    await access(join(output.bundleDir ?? "", "reviews", "0001", beforeArtifact));
    await access(join(output.bundleDir ?? "", "reviews", "0001", afterArtifact));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runAskReviewer passes with a warning and retains evidence when another answer is usable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-ask-retain-partial-error-"));
  try {
    const output = await runAskReviewer({
      cwd: dir,
      question: "do you agree?",
      request: "review the plan",
      config: {
...baseConfig,
retainBundles: "on-failure",
externalAgents: agentCatalog(
jsonReviewer("passing", "{verdict:'pass',summary:'answer ready',findings:[]}"),
jsonReviewer("bad-json", "{verdict:'maybe',summary:'invalid verdict',findings:[]}")
        ),
review: { activeReviewers: [
          { source: "external", id: "passing" },
          { source: "external", id: "bad-json" }
        ] },
      },
    });

    assert.equal(output.result?.verdict, "pass");
    assert.equal(output.result?.error, "partial_reviewer_error");
    assert.equal(output.bundleRetained, true);
    await access(join(output.bundleDir ?? "", "questions", "0001", "reviewers", "bad-json", "raw-output.txt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview prompt preserves request context and original baseline across continued work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-review-continued-"));
  try {
    await writeFile(join(dir, "main.tf"), "sample_client_image = \"before\"\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "main.tf"), "sample_client_image = \"during\"\n", "utf8");
    await writeFile(join(dir, "main.tf"), "sample_client_image = \"after-geolite2\"\n", "utf8");

    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: {
  "prompt-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const ok=s.includes('Initial user request:')",
          "&& s.includes('update sample-client-alpha release bits')",
          "&& s.includes('Additional user guidance during the same agent run:')",
          "&& s.includes('the -geolite2 needs to go back for sample-client-beta')",
          "&& s.includes('-sample_client_image = \"before\"')",
          "&& s.includes('+sample_client_image = \"after-geolite2\"');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'ok',findings:[]}",
          ":{verdict:'needs_changes',summary:'missing context',findings:[{severity:'blocking',file:'main.tf',line:null,issue:'prompt lacked continued context',recommendation:'include original and mid-run request context'}]}));",
          "});",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "prompt-checker" }
      ] },
    };

    const output = await runReview({
      cwd: dir,
      request: [
        "Initial user request:",
        "update sample-client-alpha release bits",
        "",
        "Additional user guidance during the same agent run:",
        "2. the -geolite2 needs to go back for sample-client-beta",
      ].join("\n"),
      before,
      config,
    });

    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runAskReviewer answers with request and evidence even when there is no patch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-ask-reviewer-"));
  try {
    const evidence = createEvidenceState();
    evidence.events.push({
      sequence: 1,
      phase: "tool_call",
      toolName: "read",
      summary: "planning-session-tool read terraform files before proposing a plan",
      candidatePaths: ["main.tf"],
      riskSignals: [],
    });
    evidence.finalAssistantSummaries.push("Plan: update shared docker locals after confirming release branch naming.");

    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: {
  "prompt-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const ok=s.includes('Reviewer question:')",
          "&& s.includes('does this plan look legit?')",
          "&& s.includes('Plan the sample-client-alpha release update')",
          "&& s.includes('planning-session-tool')",
          "&& s.includes('no baseline available');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'The plan is reviewable from evidence even without a patch.',findings:[]}",
          ":{verdict:'needs_changes',summary:'missing planning context',findings:[{severity:'blocking',file:'session',line:null,issue:'prompt lacked planning evidence',recommendation:'include evidence for no-patch reviewer questions'}]}));",
          "});",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "prompt-checker" }
      ] },
    };

    const output = await runAskReviewer({
      cwd: dir,
      question: "does this plan look legit?",
      request: "Plan the sample-client-alpha release update",
      config,
      evidence,
    });

    assert.equal(output.result?.verdict, "pass");
    assert.match(output.result?.summary ?? "", /reviewable from evidence/);
    assert.deepEqual(output.reviewerDisplayLabels, { "prompt-checker": "prompt-checker" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accepted reviewer Q&A is visible to later automatic and question reviews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-accepted-question-evidence-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const evidence = createEvidenceState();
    recordAcceptedReviewerQuestion(evidence, {
      question: "show the exact fix",
      acceptedAnswer: "Use:\n\n```diff\n-before\n+after\n```",
    });
    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: {
  "prompt-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const ok=s.includes('Accepted reviewer questions and answers')",
          "&&s.includes('show the exact fix')",
          "&&s.includes('```diff');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'accepted Q&A visible',findings:[]}",
          ":{verdict:'needs_changes',summary:'missing accepted Q&A',findings:[]}));",
          "});",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "prompt-checker" }
      ] },
    };

    const automatic = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
      evidence,
    });
    const question = await runAskReviewer({
      cwd: dir,
      question: "is that still right?",
      request: "change index",
      before,
      config,
      evidence,
    });

    assert.equal(automatic.result?.verdict, "pass");
    assert.equal(question.result?.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("correction-attempt escalation reaches automatic and question review prompts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-guidance-escalation-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
implementationGuidanceAfterCorrectionAttempts: 1,
externalAgents: {
  "prompt-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const ok=s.includes('Concrete-guidance escalation is active: 1 correction attempt(s) have occurred, meeting the configured threshold of 1')",
          "&&s.includes('concise prose that explains and defends the proposed correction')",
          "&&s.includes('concise fenced implementation diff showing exactly what code you expect to see for that finding to pass')",
          "&&s.includes('the diff does not have to be minimal')",
          "&&s.includes('rendered under the formatted Guidance section');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'escalation visible',findings:[]}",
          ":{verdict:'needs_changes',summary:'missing escalation',findings:[]}));",
          "});",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "prompt-checker" }
      ] },
    };

    const automatic = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
      correctionAttemptCount: 1,
    });
    const question = await runAskReviewer({
      cwd: dir,
      question: "what exact change remains?",
      request: "change index",
      before,
      config,
      correctionAttemptCount: 1,
    });

    assert.equal(automatic.result?.verdict, "pass");
    assert.equal(question.result?.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concrete-guidance escalation starts at the configured correction-attempt threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-guidance-threshold-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    const config: ReviewGateConfig = {
...baseConfig,
implementationGuidanceAfterCorrectionAttempts: 2,
externalAgents: {
  "threshold-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const active=s.includes('Concrete-guidance escalation is active:');",
          "const below=s.includes('below threshold');",
          "const ok=below?!active:active&&s.includes('2 correction attempt(s) have occurred, meeting the configured threshold of 2');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'threshold honored',guidance:null,findings:[],error:null}",
          ":{verdict:'needs_changes',summary:'wrong threshold mode',guidance:null,findings:[],error:null}));",
          "});",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "threshold-checker" }
      ] },
    };

    const below = await runReview({
      cwd: dir,
      request: "below threshold",
      before,
      config,
      correctionAttemptCount: 1,
    });
    const reached = await runReview({
      cwd: dir,
      request: "threshold reached",
      before,
      config,
      correctionAttemptCount: 2,
    });

    assert.equal(below.result?.verdict, "pass");
    assert.equal(reached.result?.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview frames temp-like outside files as captured side effects, not submitted changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-side-effects-"));
  const outside = join(tmpdir(), `test_debug_${Date.now()}.js`);
  // The captured side-effect summary labels an outside path with forward
  // slashes on every host, so that is the reviewer-side expectation; the raw
  // fixture write and cleanup keep the native spelling. On Windows the
  // recorded Bash redirect names the target as a single-quoted slash path
  // (embedded apostrophes escaped) so the shell token scan reads it instead
  // of swallowing the backslash escapes; POSIX keeps the raw spelling.
  const outsideLabel = outside.split(sep).join("/");
  const bashRedirectTarget = process.platform === "win32"
    ? `'${outside.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`
    : outside;
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    const evidence = createEvidenceState();
    await recordToolCallEvidence({
      state: evidence,
      cwd: dir,
      toolName: "bash",
      toolInput: { command: `cat > ${bashRedirectTarget} <<EOF\nconsole.log('debug')\nEOF` },
      snapshotOptions: {
        maxFileBytes: baseConfig.maxFileBytes,
        maxSnapshotBytes: baseConfig.maxSnapshotBytes,
      },
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await writeFile(outside, "console.log('debug')\n", "utf8");

    const config: ReviewGateConfig = {
...baseConfig,
externalAgents: {
  "prompt-checker": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "let s='';",
          "process.stdin.on('data',c=>s+=c);",
          "process.stdin.on('end',()=>{",
          "const submitted=(s.match(/<submitted_changes_json>\\n([\\s\\S]*?)\\n<\\/submitted_changes_json>/)||[])[1]||'';",
          "const side=(s.match(/<captured_side_effect_changes_json>\\n([\\s\\S]*?)\\n<\\/captured_side_effect_changes_json>/)||[])[1]||'';",
          "const submittedPatch=(s.match(/<submitted_patch_diff>\\n([\\s\\S]*?)\\n<\\/submitted_patch_diff>/)||[])[1]||'';",
          "const sidePatch=(s.match(/<captured_side_effect_patch_diff>\\n([\\s\\S]*?)\\n<\\/captured_side_effect_patch_diff>/)||[])[1]||'';",
          `const outside=${JSON.stringify(outsideLabel)};`,
          "const ok=submitted.includes('index.ts')",
          "&& !submitted.includes(outside)",
          "&& side.includes(outside)",
          "&& side.includes('external_temp_like')",
          "&& side.includes('heuristic')",
          "&& submittedPatch.includes('+after')",
          "&& !submittedPatch.includes(outside)",
          "&& sidePatch.includes(outside)",
          "&& s.includes('A temp-like side-effect classification is a heuristic');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'side effects framed separately',findings:[]}",
          ":{verdict:'needs_changes',summary:'side effects were not framed separately',findings:[{severity:'blocking',file:'reviewer-prompt',line:null,issue:'external temp side effect was mixed into submitted changes',recommendation:'separate submitted changes from captured side effects'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "prompt-checker" }
      ] },
    };

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
      evidence,
    });

    assert.equal(output.result?.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

function blockingReviewer(
  id: string,
  ownMarker: string,
  otherMarker: string,
  issue: string,
  recommendation: string,
): ExternalAgentConfig {
  return {
    id,
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
      [
        "const fs=require('node:fs');",
        `const own=${JSON.stringify(ownMarker)};`,
        `const other=${JSON.stringify(otherMarker)};`,
        `const issue=${JSON.stringify(issue)};`,
        `const recommendation=${JSON.stringify(recommendation)};`,
        `const guidance=${JSON.stringify(`Apply ${id}:\n\n\`\`\`diff\n-${id} old\n+${id} new\n\`\`\``)};`,
        "fs.writeFileSync(own,'started');",
        "const deadline=Date.now()+2000;",
        "while(!fs.existsSync(other)&&Date.now()<deadline){}",
        "if(!fs.existsSync(other)){process.stdout.write(JSON.stringify({verdict:'error',summary:'other reviewer did not start',findings:[]}));process.exit(0);}",
        "process.stdin.resume();",
          "process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',guidance,findings:[{severity:'blocking',file:'index.ts',line:null,issue,recommendation}]})));",
        ].join(""),
      ],
      timeoutMs: 15000,
    },
  };
}

function jsonReviewer(id: string, objectLiteral: string): ExternalAgentConfig {
  return {
    id,
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify(${objectLiteral})))`,
      ],
      timeoutMs: 15000,
    },
  };
}

function exitReviewer(id: string): ExternalAgentConfig {
  return {
    id,
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", "process.exit(1)"],
      timeoutMs: 15000,
    },
  };
}

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

// ── exactChange tests ────────────────────────────────────────────────────────

test("runReview rejects exactChange without changeIdentity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-no-ci-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: baseConfig,
      exactChange: {
        changedPaths: ["index.ts"],
        patch: "diff --git a/index.ts b/index.ts\n--- a/index.ts\n+++ b/index.ts\n@@ -1 +1 @@\n-before\n+after\n",
        truncated: false,
        omitted: [],
      },
    });

    assert.equal(output.changed, false);
    assert.ok(output.error?.includes("exactChange requires changeIdentity"), `expected error about exactChange requiring changeIdentity, got: ${output.error}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview treats exactChange nonempty changedPaths as reviewable even with no workspace content changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-mode-"));
  try {
    await writeFile(join(dir, "script.sh"), "#!/bin/sh\necho hi\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });

    // No actual file content change — simulate a mode-only change via exactChange.
    // The workspace snapshot comparison will show no changes, but exactChange says there are.
    const output = await runReview({
      cwd: dir,
      request: "make script executable",
      before,
      config: baseConfig,
      changeIdentity: {
        baseCommit: "a".repeat(40),
        candidateCommit: "b".repeat(40),
      },
      exactChange: {
        changedPaths: ["script.sh"],
        patch: "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n",
        truncated: false,
        omitted: [],
      },
    });

    // Should NOT return no_initial_changes — the exactChange says there are changes.
    assert.equal(output.changed, true, "exactChange should make changes reviewable");
    assert.notEqual(output.noReviewReason, "no_initial_changes", "should not skip review due to no_initial_changes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview uses exactChange patch in review bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-patch-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const exactPatch = "diff --git a/index.ts b/index.ts\n--- a/index.ts\n+++ b/index.ts\n@@ -1 +1 @@\n-before\n+after\n";
    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: { ...baseConfig, retainBundles: "always" },
      changeIdentity: {
        baseCommit: "a".repeat(40),
        candidateCommit: "b".repeat(40),
      },
      exactChange: {
        changedPaths: ["index.ts"],
        patch: exactPatch,
        truncated: false,
        omitted: [],
      },
    });

    assert.equal(output.changed, true);
    // Verify the exact patch was written to the bundle.
    const bundlePatch = await readFile(join(output.invocationDir!, "patch.diff"), "utf8");
    assert.equal(bundlePatch, exactPatch, "bundle patch should be the exactChange patch");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview records exactChange truncation in metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-trunc-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: { ...baseConfig, retainBundles: "always" },
      changeIdentity: {
        baseCommit: "a".repeat(40),
        candidateCommit: "b".repeat(40),
      },
      exactChange: {
        changedPaths: ["index.ts", "other.ts"],
        patch: "diff --git a/index.ts b/index.ts\n# truncated\n",
        truncated: true,
        omitted: [{ path: "other.ts", reason: "truncated_by_max_patch_bytes" }],
      },
    });

    assert.equal(output.changed, true);
    // Verify metadata contains truncation info.
    const metadata = JSON.parse(await readFile(join(output.invocationDir!, "metadata.json"), "utf8"));
    assert.equal(metadata.exactPatchTruncated, true, "metadata should record exactPatchTruncated");
    assert.ok(Array.isArray(metadata.exactChangedPaths), "metadata should have exactChangedPaths");
    assert.ok(Array.isArray(metadata.exactOmittedDiffs), "metadata should have exactOmittedDiffs");
    assert.equal(metadata.exactOmittedDiffs[0].path, "other.ts");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview serial behavior unchanged when exactChange is omitted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-serial-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    // No exactChange — should behave exactly as before.
    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: { ...baseConfig, retainBundles: "always" },
    });

    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    // No exactChange metadata should be present.
    const metadata = JSON.parse(await readFile(join(output.invocationDir!, "metadata.json"), "utf8"));
    assert.equal(metadata.exactChangedPaths, undefined, "no exactChangedPaths when exactChange omitted");
    assert.equal(metadata.exactPatchTruncated, undefined, "no exactPatchTruncated when exactChange omitted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview exactChange with empty changedPaths and no workspace changes returns no_initial_changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-empty-"));
  try {
    await writeFile(join(dir, "index.ts"), "same\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });

    // exactChange with empty changedPaths — should still skip.
    const output = await runReview({
      cwd: dir,
      request: "no change",
      before,
      config: baseConfig,
      changeIdentity: {
        baseCommit: "a".repeat(40),
        candidateCommit: "b".repeat(40),
      },
      exactChange: {
        changedPaths: [],
        patch: "",
        truncated: false,
        omitted: [],
      },
    });

    assert.equal(output.changed, false);
    assert.equal(output.noReviewReason, "no_initial_changes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview rejects malformed exactChange fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-exact-malformed-"));
  try {
    await writeFile(join(dir, "index.ts"), "same\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: baseConfig.maxFileBytes,
      maxSnapshotBytes: baseConfig.maxSnapshotBytes,
    });

    const ci = { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40) };

    // Test: changedPaths is not an array.
    const out1 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: "not-array" as any, patch: "", truncated: false, omitted: [] },
    });
    assert.ok(out1.error?.includes("changedPaths must be an array"), `expected changedPaths error, got: ${out1.error}`);

    // Test: patch is not a string.
    const out2 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: [], patch: 123 as any, truncated: false, omitted: [] },
    });
    assert.ok(out2.error?.includes("patch must be a string"), `expected patch error, got: ${out2.error}`);

    // Test: truncated is not a boolean.
    const out3 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: [], patch: "", truncated: "yes" as any, omitted: [] },
    });
    assert.ok(out3.error?.includes("truncated must be a boolean"), `expected truncated error, got: ${out3.error}`);

    // Test: omitted is not an array.
    const out4 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: [], patch: "", truncated: false, omitted: "not-array" as any },
    });
    assert.ok(out4.error?.includes("omitted must be an array"), `expected omitted error, got: ${out4.error}`);

    // Test: exactChange is null.
    const out5 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: null as any,
    });
    assert.ok(out5.error?.includes("exactChange must be an object"), `expected object error, got: ${out5.error}`);

    // Test: changedPaths contains null.
    const out6 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: [null as any], patch: "", truncated: false, omitted: [] },
    });
    assert.ok(out6.error?.includes("changedPaths must contain non-empty strings"), `expected non-empty strings error, got: ${out6.error}`);

    // Test: omitted entry is null.
    const out7 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: ["a.ts"], patch: "", truncated: true, omitted: [null as any] },
    });
    assert.ok(out7.error?.includes("omitted entries must be objects"), `expected omitted objects error, got: ${out7.error}`);

    // Test: omitted path not in changedPaths.
    const out8 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: ["a.ts"], patch: "", truncated: true, omitted: [{ path: "b.ts", reason: "truncated" }] },
    });
    assert.ok(out8.error?.includes("omitted path not in changedPaths"), `expected omitted path error, got: ${out8.error}`);

    // Test: truncated false with omitted entries.
    const out9 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: ["a.ts"], patch: "", truncated: false, omitted: [{ path: "a.ts", reason: "truncated" }] },
    });
    assert.ok(out9.error?.includes("cannot have omitted entries when truncated is false"), `expected truncation consistency error, got: ${out9.error}`);

    // Test: patch exceeds maxPatchBytes.
    const out10 = await runReview({
      cwd: dir, request: "test", before, config: baseConfig,
      changeIdentity: ci,
      exactChange: { changedPaths: ["a.ts"], patch: "x".repeat(baseConfig.maxPatchBytes + 1), truncated: false, omitted: [] },
    });
    assert.ok(out10.error?.includes("exceeds maxPatchBytes"), `expected maxPatchBytes error, got: ${out10.error}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #193: settle-time capture reuse. The three settlement paths (runReview,
// collectPausedReviewExchange, and runAskReviewer via collectCurrentChanges)
// must pass the completed same-root baseline they already hold as
// reuseUnchangedFrom: unchanged entries are reused by reference after
// re-verification, changes made between the baseline and settle remain fully
// visible, and reviewer gate behavior is unchanged.
// ---------------------------------------------------------------------------

const settleSnapshotOptions = {
  maxFileBytes: baseConfig.maxFileBytes,
  maxSnapshotBytes: baseConfig.maxSnapshotBytes,
};

/** Decision-relevant fields of a record — what a review consumer observes. */
function settleDecisionFields(file: FileSnapshot | undefined) {
  if (!file) return undefined;
  return {
    exists: file.exists,
    size: file.size,
    entryType: file.entryType,
    sha256: file.sha256,
    isBinary: file.isBinary,
    content: file.content,
    omittedReason: file.omittedReason,
  };
}

/** Assert the settle capture is decision-equivalent to a fresh capture. */
function assertSettleSnapshotsEquivalent(fresh: WorkspaceSnapshot, settled: WorkspaceSnapshot): void {
  const freshPaths = [...fresh.files.keys()].sort();
  assert.deepEqual([...settled.files.keys()].sort(), freshPaths, "settle must cover exactly the fresh path set");
  for (const path of freshPaths) {
    assert.deepEqual(
      settleDecisionFields(settled.files.get(path)),
      settleDecisionFields(fresh.files.get(path)),
      `path ${path} must match the fresh capture`,
    );
  }
}

test("runReview settle on an unchanged workspace reports exactly the fresh result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-settle-unchanged-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    await writeFile(join(dir, "notes.txt"), "notes\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    // Oracle: a fresh settle capture of the same state reports no changes.
    const freshAfter = await createWorkspaceSnapshot(dir, settleSnapshotOptions);
    assert.deepEqual(compareSnapshots(before, freshAfter), []);

    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const window = state.reviewWindow!;

    const output = await runReview({
      cwd: dir,
      request: "no changes",
      before,
      config: baseConfig,
      window,
    });

    assert.equal(output.changed, false);
    assert.equal(output.noReviewReason, "no_initial_changes");
    assert.deepEqual(output.changes, []);
    assert.equal(output.result, undefined, "the reviewer gate must not run without changes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReview settle reuses unchanged records and still reports every change made after the baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-settle-changed-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    await writeFile(join(dir, "delete-me.txt"), "gone\n", "utf8");
    await writeFile(join(dir, "mode.txt"), "mode\n", "utf8");
    await writeFile(join(dir, "untouched.txt"), "keep\n", "utf8");
    if (process.platform !== "win32") {
      // A deterministic starting mode keeps the later chmod a real change
      // under any umask.
      await chmod(join(dir, "mode.txt"), 0o644);
    }
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    // Changes between baseline and settle.
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await writeFile(join(dir, "added.txt"), "new file\n", "utf8");
    await rm(join(dir, "delete-me.txt"));
    if (process.platform !== "win32") {
      await chmod(join(dir, "mode.txt"), 0o600);
    }

    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const window = state.reviewWindow!;

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config: baseConfig,
      window,
    });

    // Reviewer gate unchanged: the fake reviewer still blocks.
    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.result?.findings[0]?.issue, "missing test");

    const byPath = new Map(output.changes.map((change) => [change.path, change]));
    assert.equal(byPath.get("index.ts")?.status, "modified");
    assert.equal(byPath.get("added.txt")?.status, "added");
    assert.equal(byPath.get("delete-me.txt")?.status, "deleted");
    if (process.platform !== "win32") {
      assert.equal(byPath.get("mode.txt")?.status, "modified", "a mode-only change must stay visible");
    }
    assert.equal(byPath.has("untouched.txt"), false);

    // The settle capture actually reused the verified unchanged record by
    // reference (a fresh capture would allocate a new one)...
    const settledBaseline = output.reviewedBaseline;
    assert.ok(settledBaseline, "a reviewed run returns its settle baseline");
    assert.equal(settledBaseline.kind, "snapshot", "a snapshot-baseline review returns a snapshot after-baseline");
    const settled = settledBaseline.kind === "snapshot" ? settledBaseline.snapshot : undefined;
    assert.ok(settled);
    assert.equal(settled.files.get("untouched.txt"), before.files.get("untouched.txt"));
    // ...and is decision-equivalent to a fresh capture of the same state.
    const freshAfter = await createWorkspaceSnapshot(dir, settleSnapshotOptions);
    assertSettleSnapshotsEquivalent(freshAfter, settled);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectPausedReviewExchange settle on an unchanged workspace records no changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-paused-unchanged-"));
  try {
    await writeFile(join(dir, "index.ts"), "same\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const window = state.reviewWindow!;

    await collectPausedReviewExchange({ cwd: dir, config: baseConfig, window });

    assert.equal(window.activeExchange, undefined, "the exchange must be settled");
    const exchange = window.exchanges[0];
    assert.ok(exchange);
    assert.deepEqual(exchange.workspaceChanges, []);
    assert.equal(exchange.workspacePatch, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectPausedReviewExchange settle reports every change made after the exchange baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-paused-changed-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    await writeFile(join(dir, "delete-me.txt"), "gone\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    // Changes between the exchange baseline and settle.
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await writeFile(join(dir, "added.txt"), "new file\n", "utf8");
    await rm(join(dir, "delete-me.txt"));

    const state = createState();
    beginAgentRun(state);
    setReviewWindowBaseline(state, before);
    const window = state.reviewWindow!;

    await collectPausedReviewExchange({ cwd: dir, config: baseConfig, window });

    assert.equal(window.activeExchange, undefined, "the exchange must be settled");
    const exchange = window.exchanges[0];
    assert.ok(exchange);
    const byPath = new Map(exchange.workspaceChanges.map((change) => [change.path, change]));
    assert.equal(byPath.get("index.ts")?.status, "modified");
    assert.equal(byPath.get("added.txt")?.status, "added");
    assert.equal(byPath.get("delete-me.txt")?.status, "deleted");
    assert.ok(exchange.workspacePatch.includes("+after"), "the settled patch must carry the new content");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runAskReviewer settle on an unchanged workspace reports no changes and still answers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-ask-settle-unchanged-"));
  try {
    await writeFile(join(dir, "index.ts"), "same\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    const output = await runAskReviewer({
      cwd: dir,
      question: "is the workspace unchanged?",
      request: "check the workspace",
      before,
      config: baseConfig,
    });

    assert.deepEqual(output.changes, []);
    // Reviewer gate unchanged: the question still reaches a reviewer.
    assert.equal(output.result?.verdict, "needs_changes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runAskReviewer settle reports every change made after the provided baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-ask-settle-changed-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    await writeFile(join(dir, "delete-me.txt"), "gone\n", "utf8");
    const before = await createWorkspaceSnapshot(dir, settleSnapshotOptions);

    // Changes between the provided baseline and settle.
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await writeFile(join(dir, "added.txt"), "new file\n", "utf8");
    await rm(join(dir, "delete-me.txt"));

    const output = await runAskReviewer({
      cwd: dir,
      question: "what changed?",
      request: "check the workspace",
      before,
      config: baseConfig,
    });

    const byPath = new Map(output.changes.map((change) => [change.path, change]));
    assert.equal(byPath.get("index.ts")?.status, "modified");
    assert.equal(byPath.get("added.txt")?.status, "added");
    assert.equal(byPath.get("delete-me.txt")?.status, "deleted");
    // Reviewer gate unchanged: the question still reaches a reviewer.
    assert.equal(output.result?.verdict, "needs_changes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
