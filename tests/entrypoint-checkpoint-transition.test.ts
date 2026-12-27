import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { activate } from "../src/index";
import * as capture from "../src/capture";
import { recordToolCallEvidence, recordToolResultEvidence } from "../src/evidence";
import { capturePrimaryOperationBoundary, settlePrimaryOperationBoundary } from "../src/review-evidence";
import { collectPausedReviewExchange, runReview } from "../src/review";
import * as reviewCheckpoint from "../src/review-checkpoint";
import * as bundle from "../src/bundle";
import { ExecutionToolManager } from "../src/execution/tool";
import {
  captureReviewCheckpoint, rawReviewCheckpointRecordPath, reviewCheckpointSessionDirectory,
  type ReviewCheckpointScope,
} from "../src/review-checkpoint";
import {
  beginAgentRun, completeActiveExchange, createState, recordReviewerFeedbackAndArmExchange, rememberUserRequest,
  setReviewWindowCheckpointBaseline,
  type ActiveReviewExchange, type ReviewExchangeContext, type ReviewGateState,
} from "../src/state";
import * as gateState from "../src/state";
import { SessionStateStore } from "../src/session-state";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { agentCatalog, fakeNeedsChangesConfig } from "./helpers";
import { waitForProcessClose } from "./helpers/owned-fixture-root";
import { plantDirectoryLink } from "./helpers/directory-link";
import {
  countingPassReviewerWithPromptDump, createSessionRuntime, extractBundleDir,
  indexTestConfig, releaseGatedCountingPassReviewer, testAgentDir, trigger, triggerAgentEnd, waitForCondition, waitForFile,
} from "./entrypoint-harness";

const exec = promisify(execFile);
// Resolved from the COMPILED test (dist-test/tests -> package root), never from
// the caller's working directory. A tracked child whose settlement cannot be
// proven leaves this entry unresolved, so the test-scratch runner retains the
// invocation root instead of deleting a failing case's evidence around it.
const { signalCleanupRefusal } = require(resolve(__dirname, "../../scripts/test-scratch-refusal.cjs")) as {
  signalCleanupRefusal(reason?: string): () => void;
};
/** The live `node:fs/promises` module object: the unconfirmed-cleanup fixtures
 * mock its `open` where a raw capture's own writer settlement must be observed,
 * so the require (not a namespace import) is what production modules call
 * through. */
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
const sessionId = "checkpoint-transition";
const original = "original before-state\n";
const afterTransition = "edit after Git metadata changed\n";
const subsequent = "later edit covered by a new file snapshot\n";
/** Written during the lost interval only, and never touched again. */
const gapOnly = "written only during the lost interval\n";

/** A counting reviewer that answers needs_changes, so the window keeps an
 * unresolved correction (and its bundle) across a later interval. */
function countingNeedsChangesReviewerWithPromptDump(id: string, invocationPath: string, promptPath: string) {
  return {
    id,
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", [
        "const fs=require('node:fs');",
        `const invocationPath=${JSON.stringify(invocationPath)};`,
        "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
        "fs.writeFileSync(invocationPath,String(count+1));",
        "let prompt='';",
        "process.stdin.on('data',(chunk)=>{prompt+=chunk;});",
        `process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(promptPath)},prompt);process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'story.txt',line:null,issue:'needs a concrete change',recommendation:'make it concrete'}]}));});`,
      ].join("")],
      timeoutMs: 15000,
    },
  };
}

async function fixture(t: TestContext, snapshotFailureFallback: boolean, verdict: "pass" | "needs_changes" = "pass",
  options: { gated?: boolean; maxCorrectionCycles?: number; activateDependencies?: Parameters<typeof activate>[1] } = {}) {
  // The spelling this fixture hands the session has to be the canonical spelling
  // the product derives from it. The arm-time root and the Git-loss classifier
  // come from `await realpath`, which canonicalizes case, while the armed
  // workspace-identity gate compares the session's path with `fs.realpathSync`,
  // whose Windows result preserves the caller's spelling. A host whose
  // temporary-directory spelling is not the on-disk canonical one therefore arms
  // a workspace the Git-loss settlement can never recognize, and the fail-closed
  // gate refuses its own replacement capture: reproduced locally by pointing
  // TMP/TEMP/TMPDIR at a correctly existing but differently spelled temporary
  // directory, which fails both cases with the hosted stack frame for frame.
  // Canonicalizing here changes no security boundary: the gate still requires
  // the arm-time root, device and inode, and it keeps refusing anything else.
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-format-")));
  const cwd = join(root, "workspace");
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
  const sessionFile = join(root, "conversation.jsonl");
  const rt = createSessionRuntime(sessionId, sessionFile, cwd);
  t.after(async () => {
    try {
      await trigger(rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, rt.ctx);
      await rm(root, { recursive: true });
    } finally {
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
  const calls = join(root, "calls");
  const prompt = join(root, "prompt");
  const started = join(root, "reviewer-started");
  const release = join(root, "reviewer-release");
  const emitted = join(root, "reviewer-emitted");
  const config = join(root, "config.json");
  process.env.PI_REVIEW_GATE_CONFIG = config;
  delete process.env.PI_REVIEW_GATE_DISABLED;
  await mkdir(cwd);
  await writeFile(sessionFile, "");
  await writeFile(join(cwd, "story.txt"), original);
  await writeFile(config, JSON.stringify({
    ...indexTestConfig, retainBundles: "always",
    ...(options.maxCorrectionCycles !== undefined ? { maxCorrectionCycles: options.maxCorrectionCycles } : {}),
    externalAgents: agentCatalog(options.gated
      ? releaseGatedCountingPassReviewer("transition-pass", calls, started, release, emitted, verdict)
      : verdict === "needs_changes"
        ? countingNeedsChangesReviewerWithPromptDump("transition-pass", calls, prompt)
        : countingPassReviewerWithPromptDump("transition-pass", calls, prompt)),
    review: { primaryEnabled: true, primaryReviewers: [{ source: "external", id: "transition-pass" }],
      evidence: { snapshotFailureFallback } },
  }));
  const git = async (...args: string[]) => (await exec("git", args, { cwd, env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "absent-gitconfig"),
    GIT_AUTHOR_NAME: "Transition Test", GIT_COMMITTER_NAME: "Transition Test",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } })).stdout.trim();
  const initGit = async (commit: boolean) => {
    await git("init", "-q");
    if (commit) {
      await git("add", "story.txt");
      await git("commit", "-qm", "seed");
    }
  };
  const startSession = async () => {
    await activate(rt.pi, options.activateDependencies ?? {});
    await trigger(rt.hooks, "session_start", { type: "session_start", reason: "startup" }, rt.ctx);
  };
  const start = async (text: string) => {
    await trigger(rt.hooks, "input", { cwd, source: "user", text }, rt.ctx);
    await trigger(rt.hooks, "before_agent_start", { cwd }, rt.ctx);
  };
  const write = async (toolCallId: string, path: string, content: string) => {
    const input = { path, content };
    await trigger(rt.hooks, "tool_call", { toolName: "write", toolCallId, input }, rt.ctx);
    await writeFile(join(cwd, path), content);
    await trigger(rt.hooks, "tool_result", { toolName: "write", toolCallId, input,
      result: { content: [{ type: "text", text: "written" }] } }, rt.ctx);
  };
  const edit = async (toolCallId: string, content: string) => write(toolCallId, "story.txt", content);
  const settle = () => triggerAgentEnd(rt.hooks, { messages: [{ role: "assistant", content: "edited story" }] }, rt.ctx);
  const store = new SessionStateStore({ sessionId, sessionFile, cwd });
  const restore = async () => (await store.restore(cwd, { agentDir: testAgentDir, sessionId }))?.state;
  const patch = async (sequence: number, file = "patch.diff") => {
    const bundleDir = extractBundleDir(rt.sent.at(-1)!.message, sequence);
    return await readFile(join(bundleDir, "reviews", String(sequence).padStart(4, "0"), file), "utf8");
  };
  return { cwd, root, sessionFile, rt, git, initGit, startSession, start, edit, write, settle, restore, patch, store,
    started, release, emitted,
    calls: () => readFile(calls, "utf8"), prompt: () => readFile(prompt, "utf8") };
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  for (const initialCommit of [false, true]) {
    test(`Primary raw baseline remains comparable after git init ${initialCommit ? "with" : "without"} a commit; fallback ${fallback}`, async (t) => {
      const f = await fixture(t, snapshotFailureFallback);
      await f.startSession();
      await f.start("edit story across Git initialization");
      const baseline = (await f.restore())?.reviewWindow?.baseline;
      assert.equal(baseline?.kind === "checkpoint" && baseline.descriptor.kind, "raw");
      await f.initGit(initialCommit);
      const head = initialCommit ? await f.git("rev-parse", "HEAD") : undefined;
      await f.edit("story-write", afterTransition);
      await f.settle();

      assert.equal(await f.calls(), "1");
      assert.match(await f.prompt(), /Review evidence method: Tools \+ workspace changes/);
      const patch = await f.patch(1);
      assert.match(patch, /^-original before-state$/m);
      assert.match(patch, /^\+edit after Git metadata changed$/m);
      assert.doesNotMatch(patch, /^(---|\+\+\+) .*\.git\//m);
      assert.doesNotMatch(f.rt.notices.join("\n"), /snapshot-failure fallback|no snapshot coverage/i);
      const settled = (await f.restore())?.reviewWindow;
      assert.equal(settled?.reviewHistory.at(-1)?.verdict, "pass");
      const response = settled?.activeExchange?.baseline;
      assert.equal(response?.kind === "checkpoint" && response.descriptor.kind, "raw", "the response keeps the verified raw comparison basis");
      if (head) assert.equal(await f.git("rev-parse", "HEAD"), head);
      else await assert.rejects(f.git("rev-parse", "--verify", "HEAD"), "review must not create an initial commit");
    });
  }

  test(`Primary Git loss warns and records the gap; subsequent edits use file snapshots with fallback ${fallback}`, async (t) => {
    const f = await fixture(t, snapshotFailureFallback);
    await f.initGit(true);
    await f.startSession();
    await f.start("edit story when the Git metadata is removed");
    const originalBaseline = (await f.restore())?.reviewWindow?.baseline;
    assert.equal(originalBaseline?.kind === "checkpoint" && originalBaseline.descriptor.kind, "git");
    await rm(join(f.cwd, ".git"), { recursive: true });
    await assert.rejects(f.git("rev-parse", "--show-toplevel"));
    await f.edit("gap-write", afterTransition);
    await f.write("gap-extra-write", "extra.txt", gapOnly);
    await f.settle();

    assert.ok(f.rt.notices.some((notice) => /warning/i.test(notice) && /Git/i.test(notice) && /lost|unavailable/i.test(notice)),
      "the loss is a local warning regardless of fallback setting");
    const state = await f.restore();
    const recordedWindows = [state?.reviewWindow, state?.lastQuestionWindow];
    const notes = recordedWindows.flatMap((window) => window?.evidence.reviewEvidenceNotes ?? []);
    assert.ok(notes.some((note) => /Git/i.test(note) && /lost|unavailable/i.test(note)),
      "the lost before-state is recorded durably in the review evidence");
    assert.ok(notes.some((note) => /Git/i.test(note) && /lost/i.test(note) && !/Tools only/i.test(note) && !/fallback is Off/i.test(note)),
      "the loss record itself claims no outcome that is not settled yet");
    const gapExchange = (state?.reviewWindow?.exchanges ?? []).filter((entry) => /not assessed/i.test(entry.workspacePatch ?? ""));
    assert.equal(gapExchange.length, 1, "the unreviewed gap interval is closed as history with an explicit unassessed workspace patch");
    assert.doesNotMatch(gapExchange[0]!.workspacePatch, /written only during the lost interval/,
      "the gap's own workspace delta is never presented as an assessed snapshot patch");
    const rebased = state?.reviewWindow?.baseline;
    assert.equal(rebased?.kind === "checkpoint" && rebased.descriptor.kind, "raw",
      "the replacement basis is a file snapshot, never a newly armed Git checkpoint");
    if (snapshotFailureFallback) {
      assert.equal(await f.calls(), "1");
      assert.match(await f.prompt(), /Tools only \(snapshot-failure fallback\)/i);
      assert.doesNotMatch(await f.patch(1), /^-original before-state$/m, "the lost interval has no snapshot patch");
      assert.equal(state?.reviewWindow?.reviewHistory.length, 1, "the gap is reviewed with Tools only");
      // The gap's own review must not present post-gap bytes as prior evidence:
      // the replacement's refreshed per-file boundaries publish only after this
      // review's evidence artifacts exist.
      const gapBundle = extractBundleDir(f.rt.sent[0]!.message, 1);
      const baselineArtifacts = await filesUnder(gapBundle, "evidence-baseline");
      assert.deepEqual(baselineArtifacts.filter((name) => name.includes("extra.txt")), [],
        "the gap-only file has no baseline artifact in its own review");
      assert.ok(baselineArtifacts.every((name) => !name.includes("story.txt"))
        || !(await Promise.all(baselineArtifacts.filter((name) => name.includes("story.txt"))
          .map(async (name) => await readFile(name, "utf8")))).some((content) => content.includes(afterTransition.trim())),
        "no baseline artifact carries the gap's post-write bytes");
      for (const evidenceFile of await filesNamed(gapBundle, "evidence.json")) {
        const bundleEvidence = JSON.parse(await readFile(evidenceFile, "utf8")) as {
          candidates?: Array<{ path?: string; baseline?: string; baselineSnapshot?: { content?: string } }>;
        };
        for (const candidate of bundleEvidence.candidates ?? []) {
          if (candidate.path !== "extra.txt") continue;
          assert.equal(candidate.baseline, "missing",
            "the gap-only file keeps its genuine pre-write state, not the refreshed post-gap bytes");
          assert.ok(!candidate.baselineSnapshot?.content?.includes(afterTransition.trim())
            && !candidate.baselineSnapshot?.content?.includes(gapOnly.trim()),
            "the gap review never serializes post-gap bytes as a captured before-state");
        }
      }
    } else {
      await assert.rejects(f.calls(), { code: "ENOENT" });
      assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: passed/i);
      assert.equal(state?.reviewWindow?.reviewHistory.length ?? 0, 0, "no verdict is invented for the unreviewed gap");
      assert.match(gapExchange[0]!.sideEffectPatch, /not assessed/i, "the skipped run discloses its side effects as unassessed, not as none");
      assert.ok(notes.some((note) => /not reviewed/i.test(note) && /fallback is Off/i.test(note)),
        "the skipped reviewer is disclosed only once that fact is known");
    }

    // An untouched file written after the settlement, then a prompt with no
    // qualifying tool call: it runs no reviewer, and the following prompt must
    // keep the forward-only basis so the first snapshot patch discloses the file.
    //
    // An unchanged settlement first: it records no snapshot pass, so neither
    // automatic no-review close may discard the replacement basis.
    if (snapshotFailureFallback) {
      await f.settle();   // the automatic observation response, with no tool call
    } else {
      await f.start("look at the story without editing it");
      await f.settle();   // an unchanged read-only turn
    }
    const unchanged = await f.restore();
    assert.equal(unchanged?.reviewWindow?.id, state?.reviewWindow?.id,
      "an unchanged settlement keeps the window that holds the forward-only replacement");
    assert.ok((unchanged?.reviewWindow?.exchanges ?? []).some((entry) => entry.activityCutoff === true),
      "an unchanged settlement never retires the activity cutoff");
    assert.equal(await f.calls().catch(() => "0"), snapshotFailureFallback ? "1" : "0",
      "the unchanged settlement runs no reviewer");
    // An unchanged manual run records no snapshot pass either: /review-now uses
    // the same predicate and keeps the window and its replacement basis.
    await f.rt.commands.get("review-now")?.("", f.rt.ctx);
    const manual = await f.restore();
    assert.equal(manual?.reviewWindow?.id, state?.reviewWindow?.id,
      "an unchanged /review-now keeps the window that holds the forward-only replacement");
    assert.ok((manual?.reviewWindow?.exchanges ?? []).some((entry) => entry.activityCutoff === true),
      "an unchanged /review-now never retires the activity cutoff");
    assert.equal(await f.calls().catch(() => "0"), snapshotFailureFallback ? "1" : "0",
      "the unchanged /review-now runs no reviewer");
    await writeFile(join(f.cwd, "afterGap.txt"), "written after the unreviewed gap\n");
    const forwardWindowId = state?.reviewWindow?.id;
    await f.start("look at the story without editing it");
    await f.settle();
    // #758: both lanes reach one review here, for opposite reasons. With the
    // fallback On the gap recorded a verdict, so the read-only turn finds nothing
    // qualifying and runs no reviewer. With the fallback Off no review was
    // recorded, so the gap's own write still satisfies the ordinary activity
    // prerequisite and this turn reviews the post-replacement drift.
    assert.equal(await f.calls().catch(() => "0"), "1", snapshotFailureFallback
      ? "the read-only turn runs no reviewer"
      : "the unreviewed gap write still qualifies, so the drift is reviewed here");
    const intervening = await f.restore();
    assert.ok(intervening?.reviewWindow, "the observation turn leaves the window open");
    const driftReview = intervening?.reviewWindow?.reviewHistory.at(-1);
    if (!snapshotFailureFallback) {
      assert.ok(driftReview, "the drift turn recorded its own verdict");
      const driftPatch = await f.patch(driftReview.sequence);
      assert.match(driftPatch, /^\+written after the unreviewed gap$/m,
        "its patch discloses the untouched file written after the gap");
      assert.doesNotMatch(driftPatch, /original before-state/, "and never certifies the lost interval");
      const driftGapOnly = /extra\.txt|written only during the lost interval/;
      assert.doesNotMatch(driftPatch, driftGapOnly, "and no gap-only work is presented as a workspace change");
    }
    await f.start("make a subsequent edit in the raw workspace");
    assert.equal((await f.restore())?.reviewWindow?.id, forwardWindowId,
      "the following prompt keeps the forward-only window instead of arming a fresh baseline");
    await f.edit("subsequent-write", subsequent);
    await f.settle();
    assert.equal(await f.calls(), "2");
    const transmission = f.rt.sent.at(-1)?.message ?? "";
    assert.match(transmission, /Review evidence method: Tools \+ workspace changes/);
    const currentState = await f.restore();
    const finalReview = currentState?.reviewWindow?.reviewHistory.at(-1);
    assert.equal(finalReview?.verdict, "pass");
    const patch = await f.patch(finalReview.sequence);
    assert.match(patch, /^-edit after Git metadata changed$/m);
    assert.match(patch, /^\+later edit covered by a new file snapshot$/m);
    if (snapshotFailureFallback) {
      assert.match(patch, /^\+written after the unreviewed gap$/m,
        "the first snapshot patch includes the untouched file written after the gap");
    }
    assert.doesNotMatch(patch, /original before-state/, "later review cannot certify the lost interval");
    const gapOnlyEvidence = /extra\.txt|written only during the lost interval/;
    assert.doesNotMatch(patch, gapOnlyEvidence, "a path touched only in the lost interval is not a later workspace change");
    assert.doesNotMatch(await f.patch(finalReview.sequence, "side-effect.patch.diff"), gapOnlyEvidence,
      "the per-file comparison boundary moves with the workspace baseline, so no stale gap diff survives");
    assert.match(transmission, /file-based snapshot baseline covers subsequent work only/,
      "the later review discloses the replacement's forward-only coverage instead of implying full-window snapshots");
    assert.doesNotMatch(transmission, /Earlier work used Tools only/,
      "a gap whose reviewer outcome is not established is never repeated as Tools-only reviewed");
    const retired = await f.restore();
    assert.ok((retired?.reviewWindow?.exchanges ?? []).every((entry) => entry.activityCutoff === undefined),
      "the recorded snapshot pass retires the activity cutoff its own review sequence supersedes");
    assert.ok((retired?.reviewWindow?.exchanges ?? []).some((entry) => /not assessed/i.test(entry.workspacePatch ?? "")),
      "the gap's unassessed workspace patch stays intact");
    const retiredNotes = [retired?.reviewWindow, retired?.lastQuestionWindow]
      .flatMap((closed) => closed?.evidence.reviewEvidenceNotes ?? []);
    assert.ok(retiredNotes.some((note) => /Git/i.test(note) && /lost|unavailable/i.test(note)),
      "the durable loss note stays intact");
  });

  test(`Primary rejects and retains an actually damaged raw checkpoint with fallback ${fallback}`, async (t) => {
    const f = await fixture(t, snapshotFailureFallback);
    await f.startSession();
    await f.start("edit story after the review baseline was damaged");
    const baseline = (await f.restore())?.reviewWindow?.baseline;
    assert.equal(baseline?.kind, "checkpoint");
    assert.equal(baseline.descriptor.kind, "raw");
    const path = rawReviewCheckpointRecordPath({ agentDir: testAgentDir, sessionId }, await realpath(f.cwd), baseline.descriptor);
    const invalidRecord = "synthetic-invalid-checkpoint-record\n";
    await writeFile(path, invalidRecord);
    // This change deliberately has no structured observations, so a fallback
    // has no reviewable activity to assess (#1210).
    await writeFile(join(f.cwd, "story.txt"), afterTransition);
    await f.settle();
    const warning = f.rt.notices.find((notice) => /warning/i.test(notice) && /verifying baseline/i.test(notice));
    assert.ok(warning, "settlement warns without throwing");
    assert.match(warning, /digest|integrity/i);
    assert.equal(await readFile(path, "utf8"), invalidRecord, "refused evidence is retained, not released or overwritten");
    await assert.rejects(f.calls(), { code: "ENOENT" });
    assert.equal(f.rt.sent.length, 0, "no substitute reviewer transmission or pass");
    if (snapshotFailureFallback) {
      // An observed edit is assessed from its own evidence. The refused record
      // and the earlier unobserved bytes are never presented as a change.
      await f.start("edit story with an observed tool");
      await f.write("observed-edit", "observed.txt", "observed edit\n");
      await f.settle();
      assert.equal(await f.calls(), "1");
      assert.match(await f.prompt(), /Tools only \(snapshot-failure fallback\)/i);
      assert.match(await f.patch(1, "side-effect.patch.diff"), /observed edit/);
      for (const file of ["patch.diff", "side-effect.patch.diff"]) {
        assert.doesNotMatch(await f.patch(1, file), /original before-state|edit after Git metadata changed|synthetic-invalid-checkpoint-record/);
      }
      assert.equal(await readFile(path, "utf8"), invalidRecord, "the later review leaves the refused evidence in place");
    } else {
      assert.match(warning, /no snapshot coverage/i);
    }
  });
}

/**
 * #758: a completed Git-loss gap with the fallback Off recorded no review, so the
 * write that qualified before the loss is still the ordinary activity prerequisite.
 * It carries post-replacement drift into review; what the replacement cannot do is
 * present the pre-gap work as a measured patch.
 */
test("a fallback-Off Git-loss gap still lets its unreviewed write carry later drift into review", async (t) => {
  const f = await fixture(t, false);
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story when the Git metadata is removed");
  await rm(join(f.cwd, ".git"), { recursive: true });
  await f.edit("gap-write", afterTransition);
  await f.settle();
  await assert.rejects(f.calls(), { code: "ENOENT" }, "the fallback-Off gap runs no reviewer");
  const gap = await f.restore();
  assert.ok(gap?.reviewWindow?.exchanges.some((entry) => entry.activityCutoff === true),
    "the completed gap is marked as the activity cutoff");

  // Something outside the session edits the workspace. The gap's write still
  // qualifies, so the drift is reviewed — but only the drift: the replacement
  // basis already carries the pre-gap bytes.
  await writeFile(join(f.cwd, "story.txt"), "written by an external writer\n");
  await f.start("look at the externally edited story");
  await f.settle();
  assert.equal(await f.calls(), "1",
    "the unreviewed gap write still satisfies the ordinary activity prerequisite for the drift");
  const drift = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
  assert.ok(drift, "the drift turn recorded a real verdict");
  const driftPatch = await f.patch(drift.sequence);
  assert.match(driftPatch, /written by an external writer/, "its patch discloses the external drift");
  assert.doesNotMatch(driftPatch, /original before-state/, "and never certifies the lost interval");
  assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);

  // A real qualifying call after that review earns its own review.
  await f.start("edit the externally edited story");
  await f.edit("qualifying-write", subsequent);
  await f.settle();
  assert.equal(await f.calls(), "2", "a new qualifying call reviews work against the replacement basis");
  assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
});

test("a fallback-Off Git-loss gap is written into the window's existing review bundle", async (t) => {
  // The prior review leaves an unresolved correction, so the window and its
  // bundle stay open across the gap and the later raw review reuses them.
  const f = await fixture(t, false, "needs_changes");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story before the Git metadata is removed");
  await f.edit("first-write", afterTransition);
  await f.settle();
  assert.equal(await f.calls(), "1", "the window has a real prior review and its bundle");
  const bundleDir = (await f.restore())?.reviewWindow?.bundleDir;
  assert.ok(bundleDir, "the retained bundle exists before the gap");

  await rm(join(f.cwd, ".git"), { recursive: true });
  await f.start("edit after the Git metadata is removed");
  await f.edit("gap-write", "written during the lost interval\n");
  await f.settle();
  const afterGap = await f.restore();
  const gapSequence = afterGap?.reviewWindow?.exchanges.at(-1)?.sequence;
  assert.ok(gapSequence !== undefined, "the gap completed as history");
  const gapDir = join(bundleDir, "exchanges", String(gapSequence).padStart(4, "0"));

  const manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as { exchangeSequences?: number[] };
  assert.ok(manifest.exchangeSequences?.includes(gapSequence), "the manifest indexes the gap exchange");
  assert.match(await readFile(join(gapDir, "submitted.patch"), "utf8"), /not assessed/i,
    "the indexed gap exchange carries its unassessed workspace patch");
  assert.match(await readFile(join(gapDir, "side-effects.patch"), "utf8"), /not assessed/i,
    "the indexed gap exchange carries its unassessed side-effect patch");
  const events = JSON.parse(await readFile(join(gapDir, "tool-events.json"), "utf8")) as Array<{ phase?: string }>;
  assert.ok(events.some((event) => event.phase === "tool_call"),
    "the gap's own tool observations are readable at the indexed path");

  // A later review reuses this bundle; the gap's artifacts must survive it.
  await f.start("make a later edit in the raw workspace");
  await f.edit("later-write", "later edit covered by a new file snapshot\n");
  await f.settle();
  assert.equal(await f.calls(), "2", "the later raw review runs");
  assert.equal((await f.restore())?.reviewWindow?.bundleDir, bundleDir, "the later review reuses the same bundle");
  const laterManifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as { exchangeSequences?: number[] };
  assert.ok(laterManifest.exchangeSequences?.includes(gapSequence), "the gap stays indexed after the later review");
  assert.match(await readFile(join(gapDir, "submitted.patch"), "utf8"), /not assessed/i,
    "the gap artifacts are still readable after the later review");
});

test("the fallback-On gap persists the replacement and its per-file boundaries together while its bundle keeps the pre-write state", async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story when the Git metadata is removed");
  await rm(join(f.cwd, ".git"), { recursive: true });
  await f.edit("gap-write", afterTransition);
  await f.write("gap-extra-write", "extra.txt", gapOnly);

  const settle = f.settle();
  // The reviewer is in flight, so the pre-invocation promotion and its
  // persistence callback have already run.
  await waitForFile(f.started);
  const saved = await f.restore();
  const window = saved?.reviewWindow;
  assert.equal(window?.baseline?.kind === "checkpoint" && window.baseline.descriptor.kind, "raw",
    "the saved window basis is the replacement file snapshot");
  const savedExtra = window?.evidence.candidates.get(join(f.cwd, "extra.txt"));
  assert.ok(savedExtra, "the gap-only candidate is persisted");
  assert.equal(savedExtra?.baseline?.exists, true,
    "the saved per-file boundary already matches the saved replacement checkpoint, so an exit mid-review cannot pair the new basis with the old boundary");

  const bundleDir = window?.bundleDir;
  assert.ok(bundleDir, "the gap review created its bundle before the reviewer launched");
  const baselineArtifacts = await filesUnder(bundleDir, "evidence-baseline");
  assert.deepEqual(baselineArtifacts.filter((name) => name.includes("extra.txt")), [],
    "the in-flight gap bundle writes no baseline artifact for the gap-only file");
  for (const evidenceFile of await filesNamed(bundleDir, "evidence.json")) {
    const viewed = JSON.parse(await readFile(evidenceFile, "utf8")) as {
      candidates?: Array<{ path?: string; baseline?: string; baselineSnapshot?: { content?: string } }>;
    };
    for (const candidate of viewed.candidates ?? []) {
      if (candidate.path !== "extra.txt") continue;
      assert.equal(candidate.baseline, "missing",
        "the gap review still sees the candidate's genuine pre-write state");
      assert.ok(!candidate.baselineSnapshot?.content?.includes(gapOnly.trim()),
        "the gap review never carries the post-gap bytes as a captured before-state");
    }
  }

  await writeFile(f.release, "");
  await settle;
  assert.equal(await f.calls(), "1");
  const settled = await f.restore();
  assert.equal(settled?.reviewWindow?.reviewHistory.at(-1)?.verdict, "pass");
});

/**
 * #758: a cancelled gap invocation records no verdict, so its write stays pending
 * exactly like a fallback-Off gap's. The replacement basis still decides what the
 * later patch can measure; it never spends the trigger.
 */
test("a cancelled fallback-On gap invocation leaves its write pending for later drift", async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story when the Git metadata is removed");
  await rm(join(f.cwd, ".git"), { recursive: true });
  await f.edit("gap-write", afterTransition);

  const settle = f.settle();
  await waitForFile(f.started);
  // The replacement is already promoted at this point; the invocation is then
  // cancelled, so no review-history entry is ever recorded for the gap.
  await f.rt.commands.get("review-cancel")?.("", f.rt.pi);
  await settle;
  // Only the cancelled invocation is held; the later ones answer at once.
  await writeFile(f.release, "");
  const afterCancel = await f.restore();
  assert.ok(afterCancel?.reviewWindow?.exchanges.some((entry) => entry.activityCutoff === true),
    "the committed gap stays the activity cutoff even though its invocation was cancelled");
  assert.equal(afterCancel?.reviewWindow?.reviewHistory.length ?? 0, 0, "the cancelled gap recorded no verdict");
  assert.equal(afterCancel?.reviewWindow?.baseline?.kind === "checkpoint"
    && afterCancel.reviewWindow.baseline.descriptor.kind, "raw", "the replacement basis stays in place");

  await writeFile(join(f.cwd, "story.txt"), "written by an external writer\n");
  await f.start("look at the externally edited story");
  await f.settle();
  assert.equal(await f.calls(), "2",
    "the cancelled invocation recorded no review, so its write still carries the drift into review");
  const drift = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
  assert.ok(drift, "the drift turn recorded a real verdict");
  assert.doesNotMatch(await f.patch(drift.sequence), /original before-state/,
    "and its patch measures only work the replacement can attribute");

  await f.start("edit the externally edited story");
  await f.edit("qualifying-write", subsequent);
  await f.settle();
  assert.equal(await f.calls(), "3", "a new qualifying call reviews work against the replacement basis");
});

test("a skipped fallback-On Git-loss response stays an explicit unreviewed gap and keeps the replacement basis", async (t) => {
  const f = await fixture(t, true);
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story before the Git metadata is removed");
  await f.edit("first-write", afterTransition);
  await f.settle();
  assert.equal(await f.calls(), "1", "the Git-backed pass runs");

  await rm(join(f.cwd, ".git"), { recursive: true });
  const noticesBeforeGap = f.rt.notices.length;
  // The pass response settles with no new user request and no qualifying call.
  await f.settle();
  assert.equal(await f.calls(), "1", "the skipped Git-loss assessment runs no second reviewer");

  const after = await f.restore();
  const window = after?.reviewWindow;
  assert.ok(window, "the window stays open instead of closing as an unchanged response");
  assert.ok(window?.baseline?.kind === "checkpoint" && window.baseline.descriptor.kind === "raw",
    "the verified replacement stays the comparison basis for subsequent work");
  assert.ok((window?.exchanges ?? []).some((entry) => entry.activityCutoff === true),
    "the gap's response exchange carries the activity cutoff that marks the unmeasured interval");
  assert.ok((window?.exchanges ?? []).some((entry) => /not assessed/i.test(entry.workspacePatch ?? "")),
    "the unmeasured interval is explicit unassessed history");
  const notes = [window?.evidence, after?.lastQuestionWindow?.evidence]
    .flatMap((evidence) => evidence?.reviewEvidenceNotes ?? []);
  assert.ok(notes.some((note) => /not reviewed/i.test(note) && /eligibility/i.test(note)),
    "the skipped gap is recorded durably as unreviewed");
  assert.doesNotMatch(f.rt.notices.slice(noticesBeforeGap).join("\n"), /review gate: passed/i,
    "the skipped gap is never reported as reviewed");

  // Written after the gap settlement and never touched again: the next review's
  // workspace comparison must disclose it, never absorb it into a fresh baseline.
  await writeFile(join(f.cwd, "afterGap.txt"), "written after the unreviewed gap\n");
  const windowId = window?.id;
  // An intervening prompt that settles with no qualifying tool call: the raw
  // comparison sees the drift, runs no reviewer, and leaves the window open.
  await f.start("look at the story without editing it");
  await f.settle();
  assert.equal(await f.calls(), "1", "the read-only turn runs no reviewer");
  const intervening = await f.restore();
  assert.ok(intervening?.reviewWindow, "the unreviewed observation turn leaves the window open");
  assert.ok((intervening?.reviewWindow?.exchanges ?? []).some((entry) => entry.activityCutoff === true),
    "the gap's activity cutoff stays in the window's history");
  await f.start("edit the story again");
  assert.equal((await f.restore())?.reviewWindow?.id, windowId,
    "the following prompt preserves the forward-only window instead of arming a fresh baseline");
  await f.write("second-write", "later.txt", "later edit covered by a new file snapshot\n");
  await f.settle();
  assert.equal(await f.calls(), "2", "a later qualifying turn reviews against the replacement");
  const review = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
  assert.ok(review !== undefined);
  assert.match(f.rt.sent.at(-1)?.message ?? "", /Review evidence method: Tools \+ workspace changes/,
    "the later review compares workspace snapshots again");
  const patch = await f.patch(review!.sequence);
  assert.match(patch, /^\+written after the unreviewed gap$/m,
    "the workspace patch includes the untouched file written after the settlement");
  assert.match(patch, /^\+later edit covered by a new file snapshot$/m, "the qualifying write is disclosed");
  assert.doesNotMatch(patch, /original before-state/,
    "the next patch excludes the pre-gap content");
});

test("a promoted Git-loss baseline never keeps a pre-gap tool sample to compare against", async (t) => {
  const f = await fixture(t, true);
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story when the Git metadata is removed");
  await rm(join(f.cwd, ".git"), { recursive: true });
  await f.edit("gap-write", afterTransition);
  // The file changes again, externally, before the replacement is captured.
  await writeFile(join(f.cwd, "story.txt"), "changed externally before the capture\n");
  await f.settle();
  assert.equal(await f.calls(), "1", "the gap is assessed Tools only");

  const afterGap = await f.restore();
  const raw = afterGap?.reviewWindow?.baseline;
  assert.equal(raw?.kind === "checkpoint" && raw.descriptor.kind, "raw", "the replacement basis is the post-change capture");
  if (raw?.kind !== "checkpoint" || raw.descriptor.kind !== "raw") throw new Error("expected the raw replacement baseline");
  // Damage the owned record so the next settlement takes an ordinary fallback.
  await writeFile(
    rawReviewCheckpointRecordPath({ agentDir: testAgentDir, sessionId }, await realpath(f.cwd), raw.descriptor),
    "synthetic-invalid-checkpoint-record\n",
  );

  await f.start("write a later file");
  await f.write("later-write", "later.txt", "written later\n");
  await f.settle();
  assert.equal(await f.calls(), "2", "the later turn falls back to Tools only and reviews");
  const review = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
  assert.ok(review !== undefined);
  const sideEffects = await f.patch(review!.sequence, "side-effect.patch.diff");
  assert.match(sideEffects, /^\+written later$/m, "the new write is disclosed");
  assert.doesNotMatch(sideEffects, /changed externally before the capture/,
    "no synthetic reverse delta is invented from the pre-gap tool sample against the new baseline");
  assert.doesNotMatch(sideEffects, /^-edit after Git metadata changed$/m,
    "the gap's own tool sample never reappears as a later change");
});

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "absent-gitconfig"),
    GIT_AUTHOR_NAME: "Transition Test", GIT_COMMITTER_NAME: "Transition Test",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } })).stdout.trim();
}

/** Every raw checkpoint record published in this session's external namespace. */
async function rawRecords(scope: ReviewCheckpointScope): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch((): [] => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name === "record.json") found.push(path);
    }
  };
  await walk(reviewCheckpointSessionDirectory(scope));
  return found.sort();
}

/** Every file path under any directory named `name` inside `root`. */
async function filesUnder(root: string, name: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, inside: boolean): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch((): [] => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, inside || entry.name === name);
      else if (inside) found.push(path);
    }
  };
  await walk(root, false);
  return found.sort();
}

/** Every file path with this basename anywhere under `root`. */
async function filesNamed(root: string, name: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch((): [] => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name === name) found.push(path);
    }
  };
  await walk(root);
  return found.sort();
}

/** A reviewer that records a marker if it ever launches. */
function reviewerConfig(marker: string, retainBundles: "never" | "always" = "never") {
  return fakeNeedsChangesConfig({
    retainBundles,
    externalAgents: {
      "gitloss-pass": {
        adapter: "generic-cli",
        command: process.execPath,
        args: [],
        review: {
          args: ["-e", [
            "const fs=require('node:fs');let input='';",
            "process.stdin.on('data',chunk=>input+=chunk);",
            "process.stdin.on('end',()=>{",
            `fs.appendFileSync(${JSON.stringify(marker)},'ran\\n');`,
            "process.stdout.write(JSON.stringify({verdict:'pass',summary:'cancelled',findings:[]}));",
            "});",
          ].join("")],
          timeoutMs: 15000,
        },
      },
    },
    review: { activeReviewers: [{ source: "external", id: "gitloss-pass" }] },
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  test(`a Git-loss transition never overwrites a distinct sound baseline (fallback ${fallback})`, { timeout: 40000 }, async () => {
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-mixed-${fallback}`);
    // Two shapes of the same refusal. The sound cumulative raw baseline may be
    // the run's before-state; or the lost exchange Git baseline may be, while
    // the window's cumulative basis stays the distinct sound raw descriptor.
    // A loss proved for the exchange alone never transfers that basis.
    for (const lostGitAsBefore of [false, true]) {
      const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
      const root = await mkdtemp(join(tmpdir(), "prg-gitloss-mixed-"));
      process.env.GIT_CEILING_DIRECTORIES = root;
      const marker = join(root, "reviewer-ran");
      const config = reviewerConfig(marker);
      try {
        await mkdir(join(root, "workspace"));
        const cwd = await realpath(join(root, "workspace"));
        await writeFile(join(cwd, "story.txt"), original);
        // A sound cumulative raw baseline for this workspace…
        const rawCapture = await captureReviewCheckpoint(cwd, `raw-${randomUUID()}`, { scope });
        assert.equal(rawCapture.status, "ok", JSON.stringify(rawCapture));
        if (rawCapture.status !== "ok") return;
        const rawBaseline = { kind: "checkpoint" as const, descriptor: rawCapture.value, cwd, capturedAt: new Date().toISOString() };
        // …then the workspace gains its own repository and a distinct live Git
        // baseline is armed in it, which is the descriptor that will be lost.
        await gitIn(cwd, "init", "-q");
        await gitIn(cwd, "add", ".");
        await gitIn(cwd, "commit", "-qm", "seed");
        const gitCapture = await captureReviewCheckpoint(cwd, `git-${randomUUID()}`, { scope });
        assert.equal(gitCapture.status, "ok", JSON.stringify(gitCapture));
        if (gitCapture.status !== "ok") return;
        assert.equal(gitCapture.value.kind, "git");
        const gitBaseline = { kind: "checkpoint" as const, descriptor: gitCapture.value, cwd, capturedAt: new Date().toISOString() };
        const state = createState();
        rememberUserRequest(state, "edit after the Git metadata is removed");
        beginAgentRun(state);
        setReviewWindowCheckpointBaseline(state, rawBaseline);
        const window = state.reviewWindow!;
        const exchange = window.activeExchange!;
        exchange.baseline = gitBaseline;
        await rm(join(cwd, ".git"), { recursive: true, force: true });
        await writeFile(join(cwd, "story.txt"), afterTransition);
        const recordsBefore = await rawRecords(scope);

        await assert.rejects(
          runReview({
            // A Pi Primary flow opts into the #758 Git-loss transition.
            allowGitBaselineReplacement: true,
            cwd, request: "edit after the Git metadata is removed",
            before: lostGitAsBefore ? gitBaseline : rawBaseline, window, config,
            evidence: window.evidence, checkpointScope: scope,
            evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          }),
          /not a git repository/,
          "a distinct cumulative basis keeps the loss on its existing fail-closed disposition",
        );
        assert.equal(window.baseline, rawBaseline, "the sound raw window baseline is not overwritten");
        assert.equal(window.activeExchange?.baseline, gitBaseline, "the exchange baseline is not overwritten");
        assert.deepEqual(await rawRecords(scope), recordsBefore, "no replacement checkpoint is written for a refused transition");
        assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer runs on a refused transition");
        assert.deepEqual(window.evidence.reviewEvidenceNotes ?? [], [], "a refused transition records no gap note");
      } finally {
        await rm(root, { recursive: true, force: true });
        if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
      }
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  test(`a Git-loss transition never adopts a replacement for a structurally equal exchange descriptor (fallback ${fallback})`, { timeout: 20000 }, async () => {
    // The exchange carries a deep copy of the same Git descriptor. Identical
    // fields confer no live-arm provenance, so its loss was never established:
    // the run keeps its existing fail-closed disposition and nothing is
    // re-baselined.
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await mkdtemp(join(tmpdir(), "prg-gitloss-clone-"));
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-clone-${fallback}`);
    const marker = join(root, "reviewer-ran");
    const config = reviewerConfig(marker);
    try {
      await mkdir(join(root, "workspace"));
      const cwd = await realpath(join(root, "workspace"));
      await writeFile(join(cwd, "story.txt"), original);
      await gitIn(cwd, "init", "-q");
      await gitIn(cwd, "add", ".");
      await gitIn(cwd, "commit", "-qm", "seed");
      const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
      assert.equal(captured.status, "ok", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
      const state = createState();
      rememberUserRequest(state, "edit after the Git metadata is removed");
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, baseline);
      const window = state.reviewWindow!;
      const exchange = window.activeExchange!;
      exchange.baseline = { kind: "checkpoint", descriptor: structuredClone(captured.value), cwd, capturedAt: new Date().toISOString() };
      await rm(join(cwd, ".git"), { recursive: true, force: true });
      await writeFile(join(cwd, "story.txt"), afterTransition);

      await assert.rejects(
        runReview({
          // A Pi Primary flow opts into the #758 Git-loss transition.
          allowGitBaselineReplacement: true,
          cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
          evidence: window.evidence, checkpointScope: scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
        }),
        /not a git repository/,
        "an unproven descriptor object keeps the fail-closed verification failure",
      );
      assert.equal(window.baseline, baseline, "the lost baseline is not replaced");
      assert.equal(window.activeExchange, exchange, "the exchange is not consumed");
      assert.deepEqual(await rawRecords(scope), [], "no replacement checkpoint is written");
      assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer runs");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  test(`a Git-loss baseline substituted during the Git-loss warning is refused (fallback ${fallback})`, { timeout: 20000 }, async () => {
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await mkdtemp(join(tmpdir(), "prg-gitloss-notify-"));
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-notify-${fallback}`);
    const marker = join(root, "reviewer-ran");
    const config = reviewerConfig(marker);
    try {
      await mkdir(join(root, "workspace"));
      const cwd = await realpath(join(root, "workspace"));
      await writeFile(join(cwd, "story.txt"), original);
      await gitIn(cwd, "init", "-q");
      await gitIn(cwd, "add", ".");
      await gitIn(cwd, "commit", "-qm", "seed");
      const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
      assert.equal(captured.status, "ok", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
      const state = createState();
      rememberUserRequest(state, "edit after the Git metadata is removed");
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, baseline);
      const window = state.reviewWindow!;
      const exchange = window.activeExchange!;
      exchange.baseline = baseline;
      await rm(join(cwd, ".git"), { recursive: true, force: true });
      // A genuinely sound raw descriptor, armed only once the repository is gone:
      // it is never one of the descriptors whose loss was positively proved.
      const sound = await captureReviewCheckpoint(cwd, `sound-${randomUUID()}`, { scope });
      assert.equal(sound.status, "ok", JSON.stringify(sound));
      if (sound.status !== "ok") return;
      assert.equal(sound.value.kind, "raw", "the substitute is a genuine raw checkpoint");
      const soundBaseline = { kind: "checkpoint" as const, descriptor: sound.value, cwd, capturedAt: new Date().toISOString() };
      await writeFile(join(cwd, "story.txt"), afterTransition);
      const recordsBefore = await rawRecords(scope);
      let substituted = false;
      let rearmed: ActiveReviewExchange | undefined;

      await assert.rejects(
        runReview({
          // A Pi Primary flow opts into the #758 Git-loss transition.
          allowGitBaselineReplacement: true,
          cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
          evidence: window.evidence, checkpointScope: scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: () => {
            if (substituted) return;
            substituted = true;
            if (!snapshotFailureFallback) {
              // Fallback Off returns from the warning before this run completes
              // anything: a callback that completes the bound exchange and arms a
              // newer one must not have that newer exchange closed as the gap.
              completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
              beginAgentRun(state);
              rearmed = window.activeExchange;
              rearmed!.baseline = soundBaseline;
              return;
            }
            // The mandatory warning is an await boundary: a distinct sound
            // descriptor takes over the exchange this run is about to consume.
            window.activeExchange!.baseline = soundBaseline;
          },
        }),
        /not a git repository/,
        "a distinct sound baseline substituted during the warning refuses the adoption",
      );
      assert.ok(substituted, "the substitution happened during the Git-loss warning");
      assert.equal(window.baseline, baseline, "the proved-lost cumulative basis is never replaced");
      if (snapshotFailureFallback) {
        assert.equal(window.activeExchange, exchange, "the live exchange is preserved, not completed");
        assert.equal(window.activeExchange?.baseline, soundBaseline, "the substituted baseline is kept");
      } else {
        assert.ok(rearmed !== undefined, "the warning callback armed a newer exchange");
        assert.equal(window.activeExchange, rearmed, "the newer active exchange is preserved, never closed as the gap");
        assert.equal(window.activeExchange?.baseline, soundBaseline, "its own basis is never overwritten");
      }
      assert.deepEqual(await rawRecords(scope), recordsBefore, "the staged replacement record is released");
      assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  test(`a Git-loss run never adopts an exchange armed during baseline verification (fallback ${fallback})`, { timeout: 20000 }, async () => {
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await mkdtemp(join(tmpdir(), "prg-gitloss-rearm-"));
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-rearm-${fallback}`);
    const marker = join(root, "reviewer-ran");
    const config = reviewerConfig(marker);
    try {
      await mkdir(join(root, "workspace"));
      const cwd = await realpath(join(root, "workspace"));
      await writeFile(join(cwd, "story.txt"), original);
      await gitIn(cwd, "init", "-q");
      await gitIn(cwd, "add", ".");
      await gitIn(cwd, "commit", "-qm", "seed");
      const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
      assert.equal(captured.status, "ok", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
      const state = createState();
      rememberUserRequest(state, "edit after the Git metadata is removed");
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, baseline);
      const window = state.reviewWindow!;
      const exchange = window.activeExchange!;
      exchange.baseline = baseline;
      await rm(join(cwd, ".git"), { recursive: true, force: true });
      await writeFile(join(cwd, "story.txt"), afterTransition);
      const recordsBefore = await rawRecords(scope);
      let rearmed: ActiveReviewExchange | undefined;
      let didRearm = false;

      await assert.rejects(
        runReview({
          // A Pi Primary flow opts into the #758 Git-loss transition.
          allowGitBaselineReplacement: true,
          cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
          evidence: window.evidence, checkpointScope: scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          onBaselineVerification: () => {
            if (didRearm) return;
            didRearm = true;
            // Verification yields: the original exchange completes and a newer one
            // inherits the very same lost descriptor.
            completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
            beginAgentRun(state);
            rearmed = window.activeExchange;
            rearmed!.baseline = baseline;
          },
        }),
        /not a git repository/,
        "a newer exchange that merely references the lost descriptor is never adopted",
      );
      assert.ok(didRearm && rearmed !== undefined, "the rearm happened during baseline verification");
      assert.notEqual(window.activeExchange, exchange, "the original exchange was completed by the callback");
      assert.equal(window.activeExchange, rearmed, "the newer exchange stays active and is never completed as the gap");
      assert.equal(window.baseline, baseline, "the proved-lost cumulative basis is never replaced");
      assert.deepEqual(window.evidence.reviewEvidenceNotes ?? [], [], "refusal precedes the durable gap note");
      assert.deepEqual(await rawRecords(scope), recordsBefore, "no replacement checkpoint is captured");
      assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
}

test("a Git-loss settlement never completes an exchange armed after its ownership check", { timeout: 20000 }, async () => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-gitloss-late-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "gitloss-late");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit after the Git metadata is removed");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const exchange = window.activeExchange!;
    exchange.baseline = baseline;
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    const recordsBefore = await rawRecords(scope);
    let scheduled = false;
    let rearmed: ActiveReviewExchange | undefined;

    await assert.rejects(
      runReview({
        // A Pi Primary flow opts into the #758 Git-loss transition.
        allowGitBaselineReplacement: true,
        cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
        evidence: window.evidence, checkpointScope: scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          // Land after the settlement's own ownership check, while the outer
          // settlement is still assembling this run's review.
          const rearm = (): void => {
            completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
            beginAgentRun(state);
            rearmed = window.activeExchange;
            rearmed!.baseline = baseline;
          };
          let hops = 4;
          const step = (): void => { if (--hops <= 0) { rearm(); return; } queueMicrotask(step); };
          queueMicrotask(step);
        },
      }),
      // Either ownership boundary may refuse first — the pre-promotion recheck or the
      // completion recheck — and both refuse the same substitution.
      /(not a git repository|exchange ownership changed before completion)/,
      "the settlement refuses to complete an exchange it no longer owns",
    );
    assert.ok(rearmed !== undefined, "the rearm landed during the outer settlement");
    assert.equal(window.activeExchange, rearmed, "the newer exchange is never completed as the gap");
    assert.equal(window.baseline, baseline, "the proved-lost cumulative basis is never replaced");
    assert.deepEqual(await rawRecords(scope), recordsBefore, "the staged replacement record is released");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

test("a Git-loss settlement never promotes against another owner's completion", { timeout: 20000 }, async () => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-gitloss-foreign-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "gitloss-foreign");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit after the Git metadata is removed");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const exchange = window.activeExchange!;
    exchange.baseline = baseline;
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    const recordsBefore = await rawRecords(scope);
    let scheduled = false;
    let foreign: ReviewExchangeContext | undefined;

    await assert.rejects(
      runReview({
        // A Pi Primary flow opts into the #758 Git-loss transition.
        allowGitBaselineReplacement: true,
        cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
        evidence: window.evidence, checkpointScope: scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          let hops = 4;
          const step = (): void => {
            if (--hops > 0) { queueMicrotask(step); return; }
            // Another owner completes this run's exchange and arms nothing: that
            // completed record is never this run's to pop or promote against.
            foreign = completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
          };
          queueMicrotask(step);
        },
      }),
      // Either ownership boundary may refuse first — the pre-promotion recheck or the
      // completion recheck — and both refuse the same substitution.
      /(not a git repository|exchange ownership changed before completion)/,
      "a completion this run did not produce is never adopted",
    );
    assert.ok(foreign !== undefined, "the other owner completed the exchange late");
    assert.equal(window.activeExchange, undefined, "no replacement exchange was armed");
    assert.equal(window.exchanges.at(-1), foreign, "the other owner's completed record is never popped");
    assert.equal(window.baseline, baseline, "the proved-lost cumulative basis is never replaced");
    assert.deepEqual(await rawRecords(scope), recordsBefore, "the staged replacement record is released");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

test("a Git-loss Tools-only fallback without a verified replacement is staged until its guarded completion", { timeout: 20000 }, async () => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-gitloss-noreplacement-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "gitloss-noreplacement");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit after the Git metadata is removed");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const exchange = window.activeExchange!;
    exchange.baseline = baseline;
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    let scheduled = false;
    let rearmed: ActiveReviewExchange | undefined;

    // No checkpoint scope is supplied, so the replacement capture fails and the
    // run falls back to the staged Tools-only basis instead.
    await assert.rejects(
      runReview({
        // A Pi Primary flow opts into the #758 Git-loss transition.
        allowGitBaselineReplacement: true,
        cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
        evidence: window.evidence,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          let hops = 4;
          const step = (): void => {
            if (--hops > 0) { queueMicrotask(step); return; }
            completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
            beginAgentRun(state);
            rearmed = window.activeExchange;
            rearmed!.baseline = baseline;
          };
          queueMicrotask(step);
        },
      }),
      // Either ownership boundary may refuse first — the pre-promotion recheck or the
      // completion recheck — and both refuse the same substitution.
      /(not a git repository|exchange ownership changed before completion)/,
      "the staged Tools-only basis refuses an exchange it no longer owns",
    );
    assert.ok(rearmed !== undefined, "the rearm landed during the outer settlement");
    assert.equal(window.activeExchange, rearmed, "the newer exchange is never completed as the gap");
    assert.equal(window.baseline, baseline, "the Tools-only basis is never promoted over the window's basis");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

test("a cancelled Git-loss Tools-only fallback with no replacement rolls back its completed exchange", { timeout: 20000 }, async (t) => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-gitloss-cancel-rollback-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "gitloss-cancel-rollback");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit after the Git metadata is removed");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const exchange = window.activeExchange!;
    exchange.baseline = baseline;
    // Outstanding evidence and a bundle directory put the run on the unreviewed
    // artifact-synchronization path, whose await is where the cancellation lands.
    window.evidence.requiresReview = true;
    window.bundleDir = join(root, "bundle");
    await mkdir(window.bundleDir, { recursive: true });
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    const controller = new AbortController();
    // With no checkpoint scope the run stages Tools only instead. Save and
    // cancel during actual artifact synchronization, not when the runner first
    // reads the bundle path to claim it, while completion is still pending.
    const bundleDir = window.bundleDir;
    const sessionFile = join(root, "conversation.jsonl");
    await writeFile(sessionFile, "");
    const store = new SessionStateStore({ sessionId: "gitloss-cancel-rollback", sessionFile, cwd });
    let concurrentSave: Promise<boolean> | undefined;
    const sync = bundle.syncReviewWindowArtifacts;
    t.mock.method(bundle, "syncReviewWindowArtifacts", async (...args: Parameters<typeof sync>) => {
      if (args[0].dir === bundleDir && concurrentSave === undefined) {
        concurrentSave = store.save(state, { waveRoots: [], bundles: [] }, config);
        controller.abort();
        await concurrentSave;
      }
      return await sync(...args);
    });

    const output = await runReview({
      // A Pi Primary flow opts into the #758 Git-loss transition.
      allowGitBaselineReplacement: true,
      cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
      evidence: window.evidence, requireNewToolActivity: true, signal: controller.signal,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.equal(await concurrentSave, true, "a session save ran at the pre-commit boundary");
    const saved = JSON.parse(await readFile(store.path, "utf8")).state.reviewWindow as {
      activeExchange?: { sequence?: number };
      exchanges?: unknown[];
    };
    assert.equal(saved.activeExchange?.sequence, exchange.sequence, "the saved exchange is still active");
    assert.deepEqual(saved.exchanges, [], "a provisional completion never reaches the sidecar");
    assert.equal(output.result?.error, "aborted", "the cancelled run reports its own cancellation");
    assert.equal(window.baseline, baseline, "the proved-lost Git basis is restored, not the staged Tools-only basis");
    assert.equal(window.activeExchange, exchange, "the original active exchange is restored");
    assert.equal(window.exchanges.length, 0, "the run's own completion is rolled back");
    const manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as { exchangeSequences?: number[] };
    assert.deepEqual(manifest.exchangeSequences, [], "the cancelled completion was never indexed");
    await assert.rejects(
      readFile(join(bundleDir, "exchanges", String(exchange.sequence).padStart(4, "0"), ".complete")),
      { code: "ENOENT" },
      "the cancelled completion never marked its exchange complete");
    assert.equal(exchange.baseline, baseline, "the restored exchange keeps its own basis");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer is invoked");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement with no live exchange still records the forward-only boundary, fallback ${fallback}`, async (t) => {
    const f = await fixture(t, snapshotFailureFallback);
    await f.initGit(true);
    await f.startSession();
    await f.start("edit story when the Git metadata is removed");
    const armed = await f.restore();
    assert.equal(armed?.reviewWindow?.baseline?.kind === "checkpoint" && armed.reviewWindow.baseline.descriptor.kind, "git");
    // A paused turn settles the exchange with no review at all: afterwards the
    // window holds its basis but has no live exchange to complete.
    await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
    await f.edit("paused-write", afterTransition);
    await f.settle();
    const paused = await f.restore();
    assert.equal(paused?.reviewWindow?.activeExchange, undefined, "the paused settlement left no live exchange");
    await rm(join(f.cwd, ".git"), { recursive: true });
    await assert.rejects(f.git("rev-parse", "--show-toplevel"));
    await f.rt.commands.get("review-unpause")?.("", f.rt.ctx);
    await f.rt.commands.get("review-now")?.("", f.rt.ctx);

    const adopted = await f.restore();
    assert.equal(adopted?.reviewWindow?.id, paused?.reviewWindow?.id, "the manual settlement keeps the window open");
    assert.equal(adopted?.reviewWindow?.baseline?.kind === "checkpoint" && adopted.reviewWindow.baseline.descriptor.kind, "raw",
      "the replacement file-snapshot basis is adopted even with no exchange to close");
    const adoptedNotes = [adopted?.reviewWindow, adopted?.lastQuestionWindow]
      .flatMap((closed) => closed?.evidence.reviewEvidenceNotes ?? []);
    assert.ok(adoptedNotes.some((note) => /Git/i.test(note) && /lost|unavailable/i.test(note)),
      "the command saves the durable loss note with the adoption, before any later hook persists");
    // A second unchanged manual run records no snapshot pass, so it must not
    // close the window: with no gap exchange, nothing else marks the boundary.
    await f.rt.commands.get("review-now")?.("", f.rt.ctx);
    const kept = await f.restore();
    assert.equal(kept?.reviewWindow?.id, adopted?.reviewWindow?.id,
      "an unchanged /review-now keeps the window whose boundary has no exchange");

    // Written after the gap and never touched again: the next qualifying review
    // must disclose it instead of absorbing it into a freshly armed baseline.
    await writeFile(join(f.cwd, "afterGap.txt"), "written after the unreviewed gap\n");
    // The drift above is external: a paused write completed before the loss is
    // not fresh qualifying activity for a review against the replacement.
    const callsBeforeDrift = await f.calls().catch(() => "0");
    await f.start("look at the workspace without editing it");
    await f.settle();
    // #758: with the fallback On the gap recorded a review, so that write spent
    // itself and an external-only delta waits for a fresh call. With the fallback
    // Off no review was recorded, so the same write still satisfies the ordinary
    // activity prerequisite and the drift is reviewed now, against the replacement.
    const driftExpected = snapshotFailureFallback ? callsBeforeDrift : String(Number(callsBeforeDrift) + 1);
    assert.equal(await f.calls().catch(() => "0"), driftExpected, snapshotFailureFallback
      ? "a reviewed gap spent the paused write, so an external-only delta waits for a fresh call"
      : "the unreviewed paused write still qualifies, so the post-replacement drift is reviewed now");
    const driftReview = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
    if (snapshotFailureFallback) {
      assert.equal(driftReview?.sequence, (await f.restore())?.reviewWindow?.reviewHistory.at(-1)?.sequence);
    } else {
      assert.ok(driftReview, "the drift turn recorded its own review");
      const driftPatch = await f.patch(driftReview!.sequence);
      assert.match(driftPatch, /^\+written after the unreviewed gap$/m,
        "its patch discloses the untouched file written after the gap");
      assert.doesNotMatch(driftPatch, /original before-state/, "and never certifies the lost interval");
    }
    await f.start("make a subsequent edit in the raw workspace");
    await f.edit("subsequent-write", subsequent);
    await f.settle();
    const review = (await f.restore())?.reviewWindow?.reviewHistory.at(-1);
    assert.ok(review, "the next qualifying turn reviews the work");
    assert.match(f.rt.sent.at(-1)?.message ?? "", /Review evidence method: Tools \+ workspace changes/);
    const patch = await f.patch(review!.sequence);
    if (snapshotFailureFallback) {
      assert.match(patch, /^\+written after the unreviewed gap$/m,
        "the next patch includes the untouched file written after the gap");
    }
    assert.match(patch, /^\+later edit covered by a new file snapshot$/m, "the qualifying write is disclosed");
    assert.doesNotMatch(patch, /original before-state/, "later review cannot certify the lost interval");
  });
}

/**
 * The synthetic tracked writer the two Git-loss deferral cases launch: one
 * host-Node child that keeps the thirty-second fixture lifetime those cases
 * were written against. `process.execPath` is what makes the launch portable —
 * a native Windows host has no `sleep` binary — and it is started argv-only
 * (no shell) and `detached`, so the marker-less ShellStart event the cases
 * supply is answered by the documented legacy readiness route: the actual child
 * pid on Windows and the actual detached process group on POSIX. Nothing here
 * claims a Windows job object, descendant coverage, or an ownership marker.
 */
const TRACKED_WRITER_ARGS = ["-e", "setTimeout(() => {}, 30_000)"];
/** Every launch and exit observation is bounded, so neither a failed spawn nor
 * a child that never reports its exit can hold a case open indefinitely. */
const TRACKED_WRITER_BOUND_MS = 5_000;

type TrackedBackgroundWriter = {
  /** The pid the launch actually reported, as handed to the ShellStart event. */
  readonly pid: number;
  /** True only once this child reported its own exit. An `error` report — a
   * failed signal or a handle fault — never stands in for it. */
  readonly exited: boolean;
  /** Post-launch `error` reports, kept for diagnosis. They are never accepted
   * as settlement, so a failed kill cannot masquerade as a stopped writer. */
  readonly problems: readonly string[];
  /** Stop the owned child and observe, under a bounded deadline, that it both
   * exited and released its handle: SIGTERM, then SIGKILL through the same
   * handle. Resolves true only on that confirmation, which is what makes the
   * retry's readiness sample see a settled writer, and only that confirmation
   * clears the scratch cleanup refusal armed before this child was launched (a
   * wrapper run only: with no invocation root no refusal exists to clear). It
   * never throws, so a case's finally block cannot overwrite the finding it is
   * already reporting; an unconfirmed cleanup leaves the refusal pending so the
   * invocation keeps its evidence, and the caller reports settlement as unknown. */
  stop(): Promise<boolean>;
};

/** One owned handle launches, tracks, and terminates the writer: no remembered
 * pid stands in for the child and no raw-pid kill reaches for it. */
async function launchTrackedBackgroundWriter(): Promise<TrackedBackgroundWriter> {
  // Armed before the child exists: a settlement this fixture cannot prove leaves
  // the invocation root retained with its evidence, instead of a passing-looking
  // teardown deleting a failing case's scratch tree. Without a test-scratch
  // invocation root this records nothing, so a direct run keeps its own evidence
  // only through the diagnostic the case reports. Only the proofs below clear
  // the refusal, and a successful case leaves no marker and no live handle behind.
  const resolveRefusal = signalCleanupRefusal("git-loss tracked background writer settlement pending");
  const child = spawn(process.execPath, TRACKED_WRITER_ARGS, { detached: true, stdio: "ignore" });
  let exited = false;
  let closed = false;
  let launchFailure: unknown;
  const problems: string[] = [];
  // One permanent listener keeps every error report and classifies it: with no
  // pid yet it is the launch failure, whose own identity is preserved as the
  // cause; once the child exists it is a failed signal or a handle fault, which
  // is diagnosis only. Neither path may set the exit flag or confirm settlement.
  const firstError = new Promise<void>((resolvePromise) => {
    child.on("error", (error) => {
      if (child.pid === undefined) launchFailure = error;
      else problems.push(String(error));
      resolvePromise();
    });
  });
  // Only the child's own exit sets the flag. Nothing else — neither an error
  // report nor a bounded wait — substitutes for it.
  child.once("exit", () => { exited = true; });
  // The handle is released only once the child is fully settled, so a retry that
  // samples liveness afterwards sees the pid and the detached group gone rather
  // than a child that merely stopped running.
  const handleClosed = new Promise<void>((resolvePromise) => {
    child.once("close", () => { closed = true; resolvePromise(); });
  });
  if (child.pid === undefined) {
    // A failed spawn reports its own cause on a later tick: wait for it under
    // the same bound instead of guessing at it.
    await waitForProcessClose(firstError, TRACKED_WRITER_BOUND_MS);
    // This launch reported no pid, so it started no child. The actual close of
    // its own handle is the only settlement proof that may clear the refusal;
    // without it the launch failure keeps the invocation's evidence.
    if (closed || await waitForProcessClose(handleClosed, TRACKED_WRITER_BOUND_MS)) resolveRefusal();
    throw new Error("the tracked background writer could not be launched"
      + ` (${launchFailure === undefined ? "no pid and no spawn error reported" : String(launchFailure)})`,
      launchFailure === undefined ? undefined : { cause: launchFailure });
  }
  const pid = child.pid;
  // Settlement is both observations together: an exit whose handle is still open
  // is not released, and a close with no exit report never proves the child's own
  // exit. Neither is substituted by a bounded wait or an error report.
  const settled = () => exited && closed;
  // Only the owned handle is signaled — never a remembered pid, a process group,
  // or anything else this fixture does not own. A failed signal is diagnosis.
  const signalWriter = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch (error) {
      problems.push(`${signal} signal failed: ${String(error)}`);
    }
  };
  const confirm = async (escalate: boolean): Promise<boolean> => {
    if (!exited) signalWriter(escalate ? "SIGKILL" : "SIGTERM");
    return await waitForProcessClose(handleClosed, TRACKED_WRITER_BOUND_MS) && settled();
  };
  return {
    pid,
    get exited() { return exited; },
    get problems() { return problems; },
    async stop() {
      if (settled() || await confirm(false) || await confirm(true)) {
        resolveRefusal();
        return true;
      }
      // Unconfirmed cleanup: the armed refusal stays pending, so the invocation
      // cannot be cleaned up, and the caller reports an unknown, not a promise.
      return false;
    },
  };
}

// Registered as two literal `test(...)` titles rather than in a fallback loop:
// .github/windows-test-coverage.json pins each required native case by exact
// declared title, and an interpolated title is not a declaration it can check.
const trackedChildCase = (snapshotFailureFallback: boolean) =>
  async (t: TestContext): Promise<void> => {
    const f = await fixture(t, snapshotFailureFallback);
    // The armed-identity gate compares the session's workspace spelling with the
    // canonical root it recorded at arm time, so the retry's adoption depends on
    // that spelling. Checked here because a regression is otherwise first visible
    // as a fail-closed `verifying baseline failed (not_a_git_repository)` refusal
    // several statements later, which names neither the workspace nor the spelling.
    assert.equal(f.cwd, await realpath(f.cwd),
      "the session's workspace spelling is the canonical root the Git-loss identity gate compares against");
    await f.initGit(true);
    await f.startSession();
    await f.start("edit story when the Git metadata is removed");
    const armed = await f.restore();
    const lostBasis = armed?.reviewWindow?.baseline;
    assert.equal(lostBasis?.kind === "checkpoint" && lostBasis.descriptor.kind, "git");
    const activeSequence = armed?.reviewWindow?.activeExchange?.sequence;
    assert.equal(typeof activeSequence, "number", "the turn armed a live exchange");
    const scope: ReviewCheckpointScope = { agentDir: testAgentDir, sessionId };
    await rm(join(f.cwd, ".git"), { recursive: true });
    await f.edit("gap-write", afterTransition);
    // A real tracked ShellStart process group that stays running across the
    // command: a capture taken now says nothing about the lost interval, and
    // neither does settling the exchange or replacing its basis.
    const writer = await launchTrackedBackgroundWriter();
    try {
      await trigger(f.rt.hooks, "tool_result", {
        toolName: "ShellStart", toolCallId: "bg-writer",
        input: { command: `${process.execPath} ${TRACKED_WRITER_ARGS.join(" ")}`, label: "slow-writer" },
        result: { kind: "pi-review-bg-shell", event: "started", id: "bg-writer", label: "slow-writer", pid: writer.pid, processGroupId: writer.pid },
      }, f.rt.ctx);
      assert.equal(writer.exited, false, "the owned writer is still running when the manual review starts");
      const recordsBefore = await rawRecords(scope);
      await f.rt.commands.get("review-now")?.("", f.rt.ctx);
      // The normal restore API correctly rejects the still-lost Git checkpoint
      // here, so the saved sidecar is read directly.
      const sidecar = JSON.parse(await readFile(f.store.path, "utf8")) as {
        state?: { reviewWindow?: {
          baseline?: { kind?: string; descriptor?: { kind?: string } };
          activeExchange?: { sequence?: number };
          exchanges?: unknown[];
        } };
      };
      assert.equal(sidecar.state?.reviewWindow?.baseline?.kind, "checkpoint");
      assert.equal(sidecar.state?.reviewWindow?.baseline?.descriptor?.kind, "git",
        "the saved window still holds the proved-lost Git basis");
      assert.equal(sidecar.state?.reviewWindow?.activeExchange?.sequence, activeSequence,
        "the live exchange is still armed in the saved state");
      assert.deepEqual(await rawRecords(scope), recordsBefore,
        "no replacement is captured while tracked background work is still running");
      assert.equal(await f.calls().catch(() => "0"), "0", "no reviewer runs while adoption is deferred");
      assert.ok(f.rt.notices.some((notice) => /deferred/i.test(notice) && /background/i.test(notice)),
        "the run is disclosed as deferred while tracked background work is running");
      assert.doesNotMatch(f.rt.notices.join("\n"), /fallback is Off|Tools only \(snapshot-failure fallback\)/,
        "a deferred run never claims a fallback disposition it did not take");
      // The deferral is a live-child decision rather than a settled one: the
      // same owned writer is still running when the deferred run returns.
      assert.equal(writer.exited, false, "the deferred run left the tracked writer running for the retry");

      assert.ok(await writer.stop(), "the owned writer settled and released its handle before the retry"
        + (writer.problems.length === 0 ? "" : ` (reported: ${writer.problems.join("; ")})`));
      await f.rt.commands.get("review-now")?.("", f.rt.ctx);
      assert.ok((await rawRecords(scope)).length > recordsBefore.length,
        "the retry captures the replacement once the tracked writer has settled");
      const adopted = await f.restore();
      assert.equal(adopted?.reviewWindow?.baseline?.kind === "checkpoint" && adopted.reviewWindow.baseline.descriptor.kind, "raw",
        "the retry adopts the raw replacement");
      assert.notEqual(adopted?.reviewWindow?.activeExchange?.sequence, activeSequence,
        "the retry settles the original exchange instead of leaving it armed");
      const gapEntries = (adopted?.reviewWindow?.exchanges ?? []).filter((entry) => entry.sequence === activeSequence);
      assert.equal(gapEntries.length, 1, "the original exchange is settled exactly once");
      assert.match(gapEntries[0]!.workspacePatch, /not assessed/i, "the settled gap exchange stays explicitly unassessed");
    } finally {
      // The passing path already stopped the child; this covers a failed
      // assertion, stays bounded, and never throws over the finding. The unknown
      // settlement is reported in every invocation mode; only a wrapper run has
      // a retention to claim, because `signalCleanupRefusal` records nothing
      // without an invocation root, so a direct run says what is unknown without
      // promising a child or a retained tree it cannot deliver.
      if (!(await writer.stop())) {
        // Match `signalCleanupRefusal`, which treats an empty root as no root.
        const wrapperRoot = process.env.PI_TEST_SCRATCH_ROOT;
        t.diagnostic(`the tracked background writer (pid ${writer.pid}) never confirmed its exit and handle`
          + ` release${writer.problems.length === 0 ? "" : ` (reported: ${writer.problems.join("; ")})`}`
          + "; whether it is still running is unknown"
          + (!wrapperRoot
            ? "; this run has no test-scratch invocation root, so no cleanup refusal was recorded and nothing"
              + " is retained on its behalf — the case teardown still attempts to remove this case's own root"
            : `; the pending cleanup refusal makes the test-scratch runner retain its invocation root`
              + ` (${wrapperRoot}) and any artifacts still present inside it`));
      }
    }
  };

test("a manual review defers Git-loss adoption while tracked background work runs and adopts on retry, fallback Off", trackedChildCase(false));
test("a manual review defers Git-loss adoption while tracked background work runs and adopts on retry, fallback On", trackedChildCase(true));

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  for (const deferred of [false, true]) {
    const when = deferred ? "after the warning returns" : "during the warning";
  test(`a cancellation at the Git-loss warning releases the replacement and keeps the original exchange (fallback ${fallback}, aborted ${when})`, { timeout: 20000 }, async () => {
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await mkdtemp(join(tmpdir(), "prg-gitloss-abort-"));
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-abort-${fallback}`);
    const marker = join(root, "reviewer-ran");
    const config = reviewerConfig(marker);
    try {
      await mkdir(join(root, "workspace"));
      const cwd = await realpath(join(root, "workspace"));
      await writeFile(join(cwd, "story.txt"), original);
      await gitIn(cwd, "init", "-q");
      await gitIn(cwd, "add", ".");
      await gitIn(cwd, "commit", "-qm", "seed");
      // A real live arm in this process: the loss classifier only acts on the
      // exact descriptor this capture bound to the workspace identity.
      const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
      assert.equal(captured.status, "ok", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
      const state = createState();
      rememberUserRequest(state, "edit after the Git metadata is removed");
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, baseline);
      const window = state.reviewWindow!;
      const exchange = window.activeExchange!;
      const limits = { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes };
      const write = { toolName: "write", toolInput: { path: "story.txt", content: afterTransition } };
      await recordToolCallEvidence({ state: window.evidence, cwd, ...write, snapshotOptions: limits, exchangeSequence: exchange.sequence });
      await writeFile(join(cwd, "story.txt"), afterTransition);
      recordToolResultEvidence({ state: window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: exchange.sequence });
      await rm(join(cwd, ".git"), { recursive: true, force: true });
      await assert.rejects(gitIn(cwd, "rev-parse", "--show-toplevel"));

      const controller = new AbortController();
      const notices: string[] = [];
      const output = await runReview({
        // A Pi Primary flow opts into the #758 Git-loss transition.
        allowGitBaselineReplacement: true,
        cwd,
        request: "edit after the Git metadata is removed",
        before: baseline,
        window,
        config,
        evidence: window.evidence,
        checkpointScope: scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
        signal: controller.signal,
        notify: (message) => {
          notices.push(message);
          // Deferred: the warning helper returns first, so the cancellation
          // lands on the settlement's own commit and rollback boundaries.
          if (deferred) queueMicrotask(() => queueMicrotask(() => controller.abort("escape")));
          else controller.abort("escape");
        },
      });

      assert.equal(output.result?.error, "aborted", "the warning-boundary cancellation follows the aborted lifecycle");
      assert.equal(output.noReviewReason, undefined, "an aborted run invents no no-review outcome");
      assert.equal(output.reviewedBaseline, undefined, "no replacement basis is promoted by a cancelled settlement");
      assert.equal(window.baseline, baseline, "the original window baseline is preserved");
      assert.equal(window.activeExchange, exchange, "the original exchange is preserved");
      assert.equal(window.activeExchange?.baseline, baseline, "the original exchange baseline is preserved");
      assert.deepEqual(window.exchanges, [], "a cancelled settlement closes no exchange");
      assert.deepEqual(await rawRecords(scope), [], "the unpublished replacement snapshot is released, not orphaned");
      assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer launches for a cancelled settlement");
      assert.ok(notices.some((notice) => /warning/i.test(notice) && /Git/i.test(notice) && /lost|unavailable/i.test(notice)),
        "the loss warning is delivered before the cancellation");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
  }
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";
  test(`a string-reason cancellation during the replacement's per-file refresh follows the aborted lifecycle (fallback ${fallback})`, { timeout: 20000 }, async (t) => {
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await mkdtemp(join(tmpdir(), "prg-gitloss-refresh-"));
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(disposableAgentDir(), `gitloss-refresh-${fallback}`);
    const marker = join(root, "reviewer-ran");
    const config = reviewerConfig(marker);
    try {
      await mkdir(join(root, "workspace"));
      const cwd = await realpath(join(root, "workspace"));
      await writeFile(join(cwd, "story.txt"), original);
      await gitIn(cwd, "init", "-q");
      await gitIn(cwd, "add", ".");
      await gitIn(cwd, "commit", "-qm", "seed");
      const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
      assert.equal(captured.status, "ok", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
      const state = createState();
      rememberUserRequest(state, "edit after the Git metadata is removed");
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, baseline);
      const window = state.reviewWindow!;
      const exchange = window.activeExchange!;
      const limits = { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes };
      const write = { toolName: "write", toolInput: { path: "story.txt", content: afterTransition } };
      await recordToolCallEvidence({ state: window.evidence, cwd, ...write, snapshotOptions: limits, exchangeSequence: exchange.sequence });
      await writeFile(join(cwd, "story.txt"), afterTransition);
      recordToolResultEvidence({ state: window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: exchange.sequence });
      await rm(join(cwd, ".git"), { recursive: true, force: true });
      await assert.rejects(gitIn(cwd, "rev-parse", "--show-toplevel"));
      assert.ok(window.evidence.candidates.size > 0, "the run owns a per-file evidence candidate to refresh");

      const controller = new AbortController();
      const realSnapshot = capture.createPathSnapshot;
      let refreshes = 0;
      t.mock.method(capture, "createPathSnapshot", async (...args: Parameters<typeof realSnapshot>) => {
        await realSnapshot(...args);
        refreshes += 1;
        // Primary aborts with a string reason, and capture.ts's helper answers
        // with its own AbortError rather than that reason object.
        controller.abort("escape");
        const error = new Error("Operation cancelled.");
        error.name = "AbortError";
        throw error;
      });

      const output = await runReview({
        // A Pi Primary flow opts into the #758 Git-loss transition.
        allowGitBaselineReplacement: true,
        cwd, request: "edit after the Git metadata is removed", before: baseline, window, config,
        evidence: window.evidence, checkpointScope: scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
        signal: controller.signal,
      });

      assert.ok(refreshes > 0, "the replacement's per-file refresh really ran");
      assert.equal(output.result?.error, "aborted", "the refresh cancellation follows the aborted lifecycle");
      assert.equal(output.noReviewReason, undefined, "an aborted run invents no no-review outcome");
      assert.equal(window.baseline, baseline, "a cancelled settlement leaves the lost baseline in place");
      assert.equal(window.activeExchange, exchange, "the original exchange is preserved");
      assert.deepEqual(await rawRecords(scope), [], "the private raw replacement is released, not orphaned");
      assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer launches for a cancelled settlement");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    }
  });
}

/**
 * Arm a window on a real Git checkpoint, then make that exact live-armed
 * before-state POSITIVELY lost: strict discovery proves the repository is gone.
 * Whether the settlement can capture a replacement is the caller's choice — the
 * no-replacement tests omit `checkpointScope`, so the staged Tools-only fallback
 * settles with no verified replacement at all.
 */
async function gitLossFixture(label: string, retainBundles: "never" | "always" = "never") {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), `prg-${label}-`));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), label);
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker, retainBundles);
  await mkdir(join(root, "workspace"));
  const cwd = await realpath(join(root, "workspace"));
  await writeFile(join(cwd, "story.txt"), original);
  await gitIn(cwd, "init", "-q");
  await gitIn(cwd, "add", ".");
  await gitIn(cwd, "commit", "-qm", "seed");
  const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
  if (captured.status !== "ok") throw new Error(`git arm failed: ${JSON.stringify(captured)}`);
  const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
  const state = createState();
  rememberUserRequest(state, "edit after the Git metadata is removed");
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, baseline);
  const window = state.reviewWindow!;
  const exchange = window.activeExchange!;
  exchange.baseline = baseline;
  // Moved aside, never deleted: a settlement that is refused must still be able
  // to retry against the ORIGINAL before-state once the metadata is readable.
  const savedGit = join(root, "saved-git-metadata");
  await rename(join(cwd, ".git"), savedGit);
  await assert.rejects(gitIn(cwd, "rev-parse", "--show-toplevel"), "the Git metadata really is gone");
  await writeFile(join(cwd, "story.txt"), afterTransition);
  return { priorCeiling, root, cwd, scope, marker, config, state, window, exchange, baseline, savedGit };
}

async function cleanupGitLoss(f: Awaited<ReturnType<typeof gitLossFixture>>): Promise<void> {
  await rm(f.root, { recursive: true, force: true });
  if (f.priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = f.priorCeiling;
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement refuses a workspace that became a different directory during its warning, fallback ${fallback}`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-swap-${fallback}`);
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      let swapped = false;
      await assert.rejects(
        runReview({
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: async () => {
            if (swapped) return;
            swapped = true;
            // The pathname now names a DIFFERENT directory, mid-warning, after
            // the replacement record was already captured: neither fallback
            // disposition may settle against it.
            await rename(f.cwd, join(f.root, "the-workspace-moved-here"));
            await mkdir(f.cwd);
            await writeFile(join(f.cwd, "story.txt"), "a different workspace at the same pathname\n");
          },
        }),
        /not a git repository/,
        "a changed workspace identity is a refusal, never an unavailable replacement capture",
      );
      assert.ok(swapped, "the swap landed while the settlement was inside its mandatory warning");
      assert.equal(f.window.baseline, f.baseline, "the proved-lost Git basis is never replaced");
      assert.equal(f.window.activeExchange, f.exchange, "the bound exchange is still the active one");
      assert.equal(f.window.exchanges.length, 0, "no exchange is settled");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs at the new pathname");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement refuses a workspace whose Git metadata is restored during its warning, fallback ${fallback}`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-restore-${fallback}`, "always");
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      let restored = false;
      await assert.rejects(
        runReview({
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: async () => {
            if (restored) return;
            restored = true;
            // The SAME metadata directory lands back at the workspace root while
            // the settlement is inside its warning. The workspace device and
            // inode are unchanged, so only the metadata entry itself can show
            // that the exact Git before-state is readable again.
            await rename(f.savedGit, join(f.cwd, ".git"));
          },
        }),
        /root-local Git metadata reappeared/,
        "restored metadata is a refusal to settle the gap, never a forward-only basis",
      );
      assert.ok(restored, "the restoration landed while the settlement was inside its mandatory warning");
      assert.equal(f.window.baseline, f.baseline, "the exact Git before-state is kept, not replaced");
      assert.equal(f.window.activeExchange, f.exchange, "the bound exchange is still the active one");
      assert.equal(f.window.exchanges.length, 0, "no exchange is settled");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "the refused run launches no reviewer");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
      assert.deepEqual(f.window.evidence.reviewEvidenceNotes ?? [], [],
        "the refused run leaves no durable coverage claim in the original window");

      // The interval is still covered: retrying with the metadata readable
      // reviews the original work against the ORIGINAL before-state.
      const retried = await runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
      });
      assert.equal(retried.result?.error, undefined, JSON.stringify(retried.result?.error));
      assert.equal(retried.result?.verdict, "pass", "the retry reviews the original interval");
      assert.equal(retried.evidenceMethod, "snapshot", "the retry is a real comparison, not a gap");
      const patch = await readFile(join(retried.bundleDir!, "reviews", String(retried.reviewSequence ?? 1).padStart(4, "0"), "patch.diff"), "utf8");
      assert.match(patch, /^-original before-state$/m, "the retry's patch compares against the original Git before-state");
      assert.match(patch, /^\+edit after Git metadata changed$/m, "and covers the work the window held");
      assert.deepEqual(await rawRecords(f.scope), [], "the retry needs no replacement file-snapshot basis");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement refuses a workspace whose parent becomes a Git repository during its warning, fallback ${fallback}`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-parent-${fallback}`, "always");
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      let enclosed = false;
      await assert.rejects(
        runReview({
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: async () => {
            if (enclosed) return;
            enclosed = true;
            // The workspace's own metadata stays gone, so the workspace identity
            // and every entry below it are untouched. What changed ABOVE it is
            // enough to make the strict capture reject this workspace on the
            // NEXT after-capture: a raw basis published here would be enclosed by
            // a different Git root and refused, so the gap may not be committed.
            await gitIn(f.root, "init", "-q");
          },
        }),
        /ancestor Git metadata appeared/,
        "a repository that appeared above the workspace is a refusal, never a forward-only basis",
      );
      assert.ok(enclosed, "the parent repository landed while the settlement was inside its mandatory warning");
      assert.equal(f.window.baseline, f.baseline, "the exact Git before-state is kept, not replaced");
      assert.equal(f.window.activeExchange, f.exchange, "the bound exchange is still the active one");
      assert.equal(f.window.exchanges.length, 0, "no exchange is settled, so the activity cutoff is unspent");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "the refused run launches no reviewer");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
      assert.deepEqual(f.window.evidence.reviewEvidenceNotes ?? [], [],
        "the refused run leaves no durable coverage claim in the original window");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

/**
 * #758 (review pass 2): the strict Git-absence probe is synchronous, which excludes
 * JavaScript callbacks — not an independent filesystem writer. It can run for seconds,
 * and a conclusive absence result says nothing about whether the directory AT the
 * workspace pathname is still the armed one. A harmless ancestor `HEAD` triggers the
 * probe; the probe seam then swaps the directory mid-probe while answering with Git's
 * exact no-repository diagnostic. The settlement must re-prove the armed identity
 * after the probe, before it may commit any fallback disposition.
 */
for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement refuses a workspace replaced at its pathname during the strict Git-absence probe, fallback ${fallback}`, { timeout: 20000 }, async (t) => {
    const f = await gitLossFixture(`gitloss-probe-swap-${fallback}`, "always");
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      let probed = 0;
      // The production probe resolves spawnSync through this same object on every
      // call, so the seam both triggers and observes the final probe.
      const childProcess = require("node:child_process") as typeof import("node:child_process");
      type SpawnResult = ReturnType<typeof childProcess.spawnSync>;
      t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof childProcess.spawnSync>): SpawnResult => {
        // An independent writer replaces the armed directory AT its pathname while
        // the probe is in flight, and Git answers its no-repository diagnostic from
        // inside the replacement directory. Later probes answer the same way: the
        // replacement is a plain directory, so only the armed identity can refuse.
        if (probed++ > 0) {
          renameSync(f.cwd, join(f.root, "the-workspace-moved-here"));
          mkdirSync(f.cwd);
          writeFileSync(join(f.cwd, "story.txt"), "a different workspace at the same pathname\n");
        }
        return {
          status: 128, signal: null, output: [], pid: 0, stdout: "",
          stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
        } as unknown as SpawnResult;
      });
      let triggered = false;
      await assert.rejects(
        runReview({
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: async () => {
            if (triggered) return;
            triggered = true;
            // A harmless ancestor file whose name is the bare-repository signature:
            // it proves nothing on its own, but it makes the settlement run the
            // strict discovery probe at its commit boundary.
            await writeFile(join(f.root, "HEAD"), "ref: refs/heads/main\n");
          },
        }),
        /not a git repository/,
        "a workspace replaced during the probe is a refusal, never a forward-only basis",
      );
      assert.ok(triggered, "the bare signature landed while the settlement was inside its mandatory warning");
      assert.ok(probed > 1,
        "the replacement lands at a probe the settlement may still commit from");
      assert.equal(f.window.baseline, f.baseline, "the proved-lost Git basis is never replaced");
      assert.equal(f.window.activeExchange, f.exchange, "the bound exchange is still the active one");
      assert.equal(f.window.exchanges.length, 0, "no exchange is settled, so no verdict is recorded");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs at the new pathname");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss settlement refuses a workspace whose bare Git repository appears above it during its warning, fallback ${fallback}`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-bare-${fallback}`, "always");
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      let enclosed = false;
      await assert.rejects(
        runReview({
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          notify: async () => {
            if (enclosed) return;
            enclosed = true;
            // A BARE repository keeps its metadata directly in the ancestor: there
            // is no `.git` entry to find at or above the workspace, and the ceiling
            // this suite sets would hide the ancestor from ordinary discovery. The
            // strict after-capture clears that ceiling and discovers it anyway, so a
            // raw basis published here would be refused by the NEXT capture.
            await gitIn(f.root, "init", "--bare", "-q");
          },
        }),
        /bare Git repository appeared above the workspace/,
        "a bare repository above the workspace is a refusal, never a forward-only basis",
      );
      assert.ok(enclosed, "the bare repository landed while the settlement was inside its mandatory warning");
      assert.equal(f.window.baseline, f.baseline, "the exact Git before-state is never promoted over");
      assert.equal(f.window.activeExchange, f.exchange, "the bound exchange is still the active one");
      assert.equal(f.window.exchanges.length, 0, "no exchange is consumed, so nothing is reported as reviewed");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "the refused run launches no reviewer");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
      assert.deepEqual(f.window.evidence.reviewEvidenceNotes ?? [], [],
        "the refused run leaves no durable coverage claim in the original window");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

test("a committed Git-loss Tools-only fallback with no verified replacement latches the session Tools only", { timeout: 20000 }, async () => {
  const f = await gitLossFixture("gitloss-latch-commit");
  const session: { primarySnapshotFallback?: boolean } = {};
  try {
    const output = await runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
      config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary", session },
    });
    assert.equal(output.result?.error, undefined, JSON.stringify(output.result?.error));
    assert.equal(output.result?.verdict, "pass", "the gap is assessed with Tools only");
    assert.equal(session.primarySnapshotFallback, true,
      "a committed fallback with no sound replacement is the ordinary #803 session transition");
    assert.equal(f.window.baseline?.kind, "tool", "the window keeps the Tools-only basis it committed");
  } finally {
    await cleanupGitLoss(f);
  }
});

// #1200: the raw replacement capture carries the configured deadline too, and an
// expired one is "no replacement" under the ordinary fallback disposition.
for (const fallback of [true, false]) {
  test(`a Git-loss replacement capture timeout is disclosed and adopts nothing (fallback ${fallback})`, { timeout: 20000 }, async (t) => {
    const f = await gitLossFixture(`gitloss-timeout-${fallback}`);
    const session: { primarySnapshotFallback?: boolean } = {};
    const notices: string[] = [];
    try {
      const capture = t.mock.method(reviewCheckpoint, "captureRawReviewCheckpointAfterGitLoss", async () => ({
        status: "failed" as const, reason: "raw_checkpoint_failed" as const, evidenceCaptureFailure: true as const,
        detail: "Review checkpoint capture timed out after 1234 ms.",
      }));
      const output = await runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: { ...f.config, reviewCaptureTimeoutMs: 1234 }, evidence: f.window.evidence, checkpointScope: f.scope,
        allowGitBaselineReplacement: true, notify: (message) => { notices.push(message); },
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: fallback, scope: "primary", session },
      });
      assert.equal(capture.mock.callCount(), 1);
      assert.equal((capture.mock.calls[0]!.arguments as unknown[] as [unknown, unknown, unknown, { reviewCaptureTimeoutMs?: number }])[3].reviewCaptureTimeoutMs, 1234);
      assert.match(notices.join("\n"), /replacement baseline capture failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/);
      assert.equal(session.primarySnapshotFallback, fallback ? true : undefined);
      if (fallback) assert.equal(f.window.baseline?.kind, "tool");
      else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(f.window.baseline, f.baseline, "Off retains the original basis for a retry");
      }
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

// #1200: the per-file baselines published with the replacement share its budget,
// so a refresh that exhausts it makes the already published replacement late.
for (const outcome of ["fallback On", "fallback Off", "cancelled", "release refused"] as const) {
  test(`a Git-loss candidate refresh past the capture deadline adopts nothing (${outcome})`, { timeout: 20000 }, async (t) => {
    const f = await gitLossFixture(`gitloss-refresh-${outcome.replace(" ", "-")}`);
    const fallback = outcome !== "fallback Off";
    const budget = 1500;
    const session: { primarySnapshotFallback?: boolean } = {};
    const notices: string[] = [];
    const controller = new AbortController();
    try {
      const limits = { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes };
      for (const path of ["story.txt", "second.txt"]) {
        const write = { toolName: "write", toolInput: { path, content: afterTransition } };
        await recordToolCallEvidence({ state: f.window.evidence, cwd: f.cwd, ...write, snapshotOptions: limits, exchangeSequence: f.exchange.sequence });
        await writeFile(join(f.cwd, path), afterTransition);
        recordToolResultEvidence({ state: f.window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: f.exchange.sequence });
      }
      const originals = [...f.window.evidence.candidates.values()].map((candidate) => [candidate, candidate.baseline] as const);
      assert.equal(originals.length, 2);
      const realSnapshot = capture.createPathSnapshot;
      let refreshes = 0;
      t.mock.method(capture, "createPathSnapshot", async (...args: Parameters<typeof realSnapshot>) => {
        // The replacement is released before any later tool-evidence read.
        if ((await rawRecords(f.scope)).length === 0) return realSnapshot(...args);
        refreshes += 1;
        await new Promise((resolve) => { setTimeout(resolve, budget + 50); });
        if (outcome === "cancelled") controller.abort("escape");
        return realSnapshot(...args);
      });
      const realRelease = reviewCheckpoint.releaseReviewCheckpoint;
      let releases = 0;
      t.mock.method(reviewCheckpoint, "releaseReviewCheckpoint", async (...args: Parameters<typeof realRelease>) => {
        releases += 1;
        return outcome === "release refused"
          ? { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "fixture release refusal" }
          : await realRelease(...args);
      });
      const run = runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: { ...f.config, reviewCaptureTimeoutMs: budget }, evidence: f.window.evidence, checkpointScope: f.scope,
        allowGitBaselineReplacement: true, signal: controller.signal, notify: (message) => { notices.push(message); },
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: fallback, scope: "primary", session },
      });
      if (outcome === "release refused") {
        await assert.rejects(run, /replacement capture could not confirm its own cleanup.*fixture release refusal/);
        assert.equal((await rawRecords(f.scope)).length, 1, "a refused release retains the record it could not remove");
      } else {
        const output = await run;
        assert.deepEqual(await rawRecords(f.scope), [], "the late replacement is released");
        if (outcome === "cancelled") {
          assert.equal(output.result?.error, "aborted");
          assert.doesNotMatch(notices.join("\n"), /timed out|fallback|Review disabled/);
        } else {
          assert.match(notices.join("\n"), /replacement baseline capture failed \(capture_timeout\): Review checkpoint capture timed out after 1500 ms/);
          if (fallback) assert.equal(output.evidenceMethod, "tool-only-fallback");
          else assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        }
      }
      assert.equal(refreshes, 1, "no refresh starts after the budget expired");
      assert.equal(releases, 1, "the replacement is released exactly once");
      assert.equal(session.primarySnapshotFallback, outcome === "fallback On" ? true : undefined);
      if (outcome === "fallback On") assert.equal(f.window.baseline?.kind, "tool");
      else {
        assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is kept for a retry");
        assert.equal(f.window.activeExchange, f.exchange);
        assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
      }
      for (const [candidate, baseline] of originals) assert.equal(candidate.baseline, baseline, "no partly refreshed baseline is published");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

test("a Git-loss Tools-only fallback cancelled at its warning never latches the session", { timeout: 20000 }, async () => {
  const f = await gitLossFixture("gitloss-latch-cancel");
  const session: { primarySnapshotFallback?: boolean } = {};
  const controller = new AbortController();
  try {
    const output = await runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
      config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, signal: controller.signal,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary", session },
      notify: () => { controller.abort(); },
    });
    assert.equal(output.result?.error, "aborted", "the cancellation still flows through the warning boundary");
    assert.equal(session.primarySnapshotFallback, undefined, "a cancelled fallback latches nothing");
    assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is kept for the retry");
    assert.equal(f.window.activeExchange, f.exchange, "the exchange is kept for the retry");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
  } finally {
    await cleanupGitLoss(f);
  }
});

/**
 * A refused settlement that captured no replacement leaves the ORIGINAL Git
 * descriptor as the window's basis. Its durable record is therefore only the
 * history of that one attempt: a later review that compares the very same
 * before-state must be able to succeed, and it must never carry an audit note
 * claiming the interval cannot be compared or that a new baseline is required.
 */
test("fallback Off without a replacement can retry the retained Git baseline without a false gap note", { timeout: 20000 }, async (t) => {
  const f = await gitLossFixture("gitloss-off-no-replacement-retry", "always");
  try {
    // One qualifying call, recorded before the settlement: this is the fact the
    // automatic fresh-activity gate reads. A settlement that adopts no
    // replacement neither spends it nor marks the interval as an unassessed gap,
    // so the retained Git basis can still be reviewed once it is measurable.
    const write = { toolName: "write", toolInput: { path: "story.txt", content: afterTransition } };
    await recordToolCallEvidence({
      state: f.window.evidence, cwd: f.cwd, ...write,
      snapshotOptions: { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes },
      exchangeSequence: f.exchange.sequence,
    });
    recordToolResultEvidence({
      state: f.window.evidence, ...write,
      result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: f.exchange.sequence,
    });
    const input = {
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline,
      window: f.window, config: f.config, evidence: f.window.evidence,
      allowGitBaselineReplacement: true,
      requireNewToolActivity: true,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "primary" as const },
    };
    // Omitting the checkpoint scope prevents the raw replacement capture.
    const skipped = await runReview(input);
    assert.equal(skipped.noReviewReason, "snapshot_evidence_unavailable");
    assert.equal(skipped.result, undefined, "fallback Off runs no reviewer");
    assert.equal(f.window.baseline, f.baseline, "the original Git basis is retained, not replaced");
    assert.equal(f.window.activeExchange, f.exchange, "an unadopted settlement never consumes the live exchange");
    assert.deepEqual(f.window.exchanges, [], "an unadopted settlement records no gap exchange");
    assert.equal(f.window.forwardOnlyGap, undefined, "an unadopted settlement sets no forward-only boundary");
    const skippedNotes = f.window.evidence.reviewEvidenceNotes ?? [];
    assert.ok(skippedNotes.some((note) => /unavailable at settlement time/.test(note)),
      `the settlement records what actually happened: ${skippedNotes.join(" | ")}`);
    assert.doesNotMatch(skippedNotes.join("\n"), /cannot be compared|until a new baseline is established/,
      "a retained basis is never recorded as permanently uncovered");

    // The SAME metadata comes back: the retained before-state is readable again,
    // so the next review compares the original interval for real.
    await rename(f.savedGit, join(f.cwd, ".git"));
    const retried = await runReview({ ...input, checkpointScope: f.scope });
    assert.equal(retried.result?.verdict, "pass",
      `the restored Git baseline is reviewed with no new qualifying call: ${JSON.stringify(retried.result?.error ?? retried.noReviewReason)}`);
    assert.equal(retried.evidenceMethod, "snapshot", "the retry is a real comparison, not a gap");
    const patch = await readFile(join(retried.invocationDir!, "patch.diff"), "utf8");
    assert.match(patch, /^-original before-state$/m, "the retry compares against the original Git before-state");
    assert.match(patch, /^\+edit after Git metadata changed$/m, "and covers the work the window held");
    const evidence = JSON.parse(await readFile(join(retried.invocationDir!, "evidence.json"), "utf8")) as {
      reviewEvidenceNotes?: string[];
    };
    const notes = (evidence.reviewEvidenceNotes ?? []).join("\n");
    assert.match(notes, /unavailable at settlement time/, "the historical record of the skipped settlement stays");
    assert.doesNotMatch(notes, /cannot be compared|until a new baseline is established/,
      "the successful comparison contradicts no permanent coverage claim");
  } finally {
    await cleanupGitLoss(f);
  }
});

/**
 * Only a Pi Primary flow that opted in adopts a forward-only replacement basis.
 * An owning run that did not — the shape the native automatic-review lane uses,
 * with its own live session scope available — still routes a positively proven
 * loss through the existing #803 typed operation/reason outcome: fallback On
 * assesses the interval with Tools only, fallback Off runs no reviewer. It gets
 * no replacement lifecycle of its own and never a second warning.
 */
for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a caller that adopts no replacement routes the proven Git loss through the ordinary #803 outcome (fallback ${fallback})`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-unadopted-${fallback}`, "always");
    const notices: string[] = [];
    try {
      assert.deepEqual(await rawRecords(f.scope), [], "a Git arm writes no raw record");
      const output = await runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline,
        window: f.window, config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
        notify: (message) => { notices.push(message); },
      });
      // The typed fact is the ordinary #803 one, never a generic throw.
      assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "git_metadata_lost" });
      assert.ok(output.result?.error === undefined, JSON.stringify(output.result?.error));
      // No replacement lifecycle: the live session scope is available, and this
      // caller still captures and adopts nothing.
      assert.deepEqual(await rawRecords(f.scope), [], "a non-adopting run captures no replacement basis");
      // The loss is stated once by the shared settlement, with its cause.
      const warnings = notices.filter((notice) => notice.startsWith("WARNING: Review evidence method")
        || notice.startsWith("WARNING: Review disabled"));
      assert.equal(warnings.length, 1, `the outcome is disclosed once: ${notices.join(" | ")}`);
      assert.equal(notices.filter((notice) => /baseline_verification: git_metadata_lost/.test(notice)).length, 1,
        "the bounded operation/reason is named once");
      const notes = f.window.evidence.reviewEvidenceNotes ?? [];
      assert.equal(notes.length, 1, `only this attempt is recorded: ${notes.join(" | ")}`);
      assert.match(notes[0]!, /unavailable at this settlement/);
      assert.doesNotMatch(notes.join("\n"), /cannot be compared|until a new baseline is established/,
        "a caller that adopts nothing never records a permanent gap");
      if (snapshotFailureFallback) {
        // The audit note describes the commitment this run actually made: it
        // adopts no forward-only replacement, but its fallback DOES move the
        // window onto the ordinary Tools-only basis.
        assert.match(notes[0]!, /committed the ordinary Tools-only fallback baseline in place of the lost Git baseline/,
          "the durable note records the basis the fallback committed");
        assert.doesNotMatch(notes[0]!, /replaced no Git baseline/,
          "and never denies a replacement it performed");
      } else {
        assert.match(notes[0]!, /replaced no Git baseline/,
          "fallback Off commits nothing, so the note says nothing was replaced");
      }

      if (snapshotFailureFallback) {
        assert.equal(output.noReviewReason, undefined);
        assert.equal(output.evidenceMethod, "tool-only-fallback", "the interval is assessed by the ordinary fallback");
        assert.equal(output.result?.verdict, "pass", "the configured reviewer assesses the gap's claims");
        assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "ran\n", "the reviewer runs once");
        assert.equal(f.window.activeExchange, undefined, "the ordinary fallback settlement completes this run's exchange");
        assert.equal(f.window.baseline?.kind, "tool", "the window takes the ordinary Tools-only basis, never a raw replacement");
        // The verdict's response basis is the SAME basis the fallback committed.
        // Reporting the superseded Git basis here would arm a response exchange of
        // a different kind than the window holds and fail the mixed-kind invariant.
        assert.equal(output.reviewedBaseline?.kind, "tool",
          "the response basis is the Tools-only basis the window actually carries");
        const exchangesBeforeRecord = f.window.exchanges.length;
        recordReviewerFeedbackAndArmExchange(f.state, {
          result: output.result!,
          reviewerResults: output.reviewerResults!,
          reviewSequence: output.reviewSequence!,
          source: "manual",
          disposition: "sent_for_observation",
          reviewedBaseline: output.reviewedBaseline!,
          snapshotCompared: false,
          displayLabels: output.reviewerDisplayLabels ?? {},
        });
        // Read through a call: the equality assertion above narrows the property
        // access itself to `undefined` for the rest of this block.
        const liveExchange = (): ActiveReviewExchange | undefined => f.window.activeExchange;
        const response = liveExchange();
        assert.ok(response !== undefined, "recording the verdict armed this run's response exchange");
        assert.equal(f.window.exchanges.length, exchangesBeforeRecord,
          "recording arms the response; it consumes no further exchange");
        assert.equal(response.baseline, output.reviewedBaseline,
          "the response exchange reviews against the committed Tools-only basis");
        assert.equal(f.window.baseline, output.reviewedBaseline,
          "and that is the one basis the window holds");
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable", "fallback Off is the handled evidence stop");
        assert.equal(output.result, undefined, "fallback Off runs no reviewer");
        assert.equal(output.changed, true, "an unmeasured interval is never reported as unchanged");
        assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
        assert.equal(f.window.baseline, f.baseline, "the proved-lost Git basis survives for a later owning review");
        assert.equal(f.window.activeExchange, f.exchange, "the evidence stop consumes no exchange");
      }
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

/**
 * #758 (review pass 1): the forward-only cutoff governs the pass-response shortcut
 * as well as the fresh-call gate. A completed Git-loss gap keeps the pass-response
 * metadata and the tool events of the interval it never assessed, and with no live
 * exchange a later automatic settlement selects that very gap as its response
 * exchange. Its pre-gap mutation must never read as captured pass-response activity
 * and carry post-gap drift past the fresh-call gate into a reviewer run.
 */
/**
 * #758 (review pass 2): the command's post-settlement generation guard cannot see
 * that the shared core completed the WRONG exchange, because it trusts the reported
 * `settledExchange`. A Pi snapshot run is therefore bound to the exchange generation
 * it started from and rechecks that binding after the awaited comparison and the
 * evidence pass, immediately before completing an exchange. Once a raw replacement is
 * adopted the next review is a real snapshot comparison, so that is the shape used
 * here: hold the comparison, complete and re-arm the exchange, release it. The older
 * run may neither consume the newer exchange nor invoke a reviewer.
 */
/**
 * #758 (review pass 2): the manual `needs_changes` branch reset the correction
 * budget and cleared the capped continuation BEFORE the exchange-generation check,
 * so a stale verdict rejected by that check could still erase a newer exchange's
 * `/review-continue` authorization and reset its cycle count. The cap is reached
 * through the real automatic path (one correction cycle, then a verdict at the cap),
 * and a refused manual verdict must leave both fields exactly as the newer work
 * left them.
 */
test("/review-now never resets the correction budget or capped continuation of a newer exchange", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "needs_changes", { gated: true, maxCorrectionCycles: 1 });
  await f.initGit(true);
  await f.startSession();
  // Reach the automatic correction cap for real: one correction cycle, then a
  // needs_changes verdict at the cap, which authorizes a capped continuation.
  await writeFile(f.release, "");
  for (const label of ["first drift", "second drift"]) {
    await f.start(`edit ${label}`);
    await f.edit("story-write", `${original}\n${label}\n`);
    await f.settle();
  }
  const capped = await f.restore();
  const cappedWindow = capped?.reviewWindow;
  assert.ok(cappedWindow, "the window survives the capped correction cycle");
  assert.ok(cappedWindow.lastCappedFollowUp,
    `the automatic correction cap was reached (cycles ${cappedWindow.correctionCycles})`);
  assert.equal(cappedWindow.correctionCycles, 1, "and the budget sits at the cap");
  const historyBefore = cappedWindow.reviewHistory.length;
  const lastHistorySequence = cappedWindow.reviewHistory.at(-1)?.sequence ?? 0;

  // A pending manual verdict is refused because newer work arms another exchange
  // on its window while its reviewer runs.
  await f.edit("story-write", `${original}\nfirst drift\nsecond drift\nmanual drift\n`);
  await rm(f.release);
  await rm(f.started, { force: true });
  const sentBefore = f.rt.sent.length;
  const review = f.rt.commands.get("review-now")?.("", f.rt.pi);
  assert.ok(review, "the manual review command exists");
  await waitForFile(f.started);
  // Arm a newer automatic turn. A genuine prompt would itself renew the
  // budget, obscuring whether the stale manual verdict changed it.
  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  await writeFile(f.release, "");
  await review;

  const after = await f.restore();
  const window = after?.reviewWindow;
  assert.ok(window, "the window itself survives");
  assert.equal(window.reviewHistory.length, historyBefore,
    "the stale needs_changes verdict records nothing");
  assert.equal(window.lastCappedFollowUp, cappedWindow.lastCappedFollowUp,
    "the authorized capped continuation survives the refused verdict");
  assert.equal(window.correctionCycles, cappedWindow.correctionCycles,
    "and the correction budget is not reset");
  const newest = window.activeExchange;
  assert.ok(newest, "the newer exchange is still the live one");
  // Any review cause it carries predates this run: the refused verdict added no
  // history entry, so it cannot have been attributed to the newer exchange.
  assert.ok(newest.causedByReviewSequence === undefined
    || newest.causedByReviewSequence <= lastHistorySequence,
    `the newer exchange is attributed only to earlier work: ${newest.causedByReviewSequence} vs ${lastHistorySequence}`);
  assert.equal(f.rt.sent.length, sentBefore, "the refused verdict's correction transmission is never delivered");
  const notices = f.rt.notices.join("\n");
  assert.match(notices, /armed or completed by newer work; its result was not recorded/,
    `the run discloses that it stopped: ${notices.slice(-500)}`);
});

/**
 * #758 (review pass 3): the generation guard must not be limited to successful
 * snapshot settlements. A later review of the adopted raw basis can instead hit a
 * typed verification failure, whose ordinary `#803` fallback warns — and that warning
 * is an await where newer work can arm another exchange on the same window. The
 * fallback may then neither promote a basis into the current window, latch Tools only
 * for the session, nor complete the newer exchange.
 */
/**
 * #758 (review pass 3): automatic review did not bind the exchange identity its
 * settlement returned. An automatic Git-loss run commits its gap, then awaits its
 * reviewer, and newer work can arm another exchange on the same window during that
 * await. Recording against the CURRENT window relabels that newer exchange as the
 * response to a verdict that never reviewed it, and moves the correction budget for
 * a cycle the newer exchange did not spend.
 */
/**
 * #758 (review pass 4): the automatic generation guard also owns the unchanged
 * path, which records no verdict at all. An unchanged settlement completes its
 * exchange, yields in artifact synchronization and status cleanup, and then decides
 * whether to close the window. Closing after newer work armed another exchange
 * would retire a baseline for work the old run never compared.
 */
test("an automatic unchanged settlement never closes a window a newer exchange took over", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  await f.settle();
  const first = await f.restore();
  assert.ok(first?.reviewWindow, "the reviewed window stays open after a pass");
  assert.equal(first?.reviewWindow.reviewHistory.length, 1, "the first review recorded its verdict");
  assert.ok(first?.reviewWindow.bundleDir !== undefined, "the window owns an evidence bundle");

  // A recorded read-only call that changes nothing: the settlement completes the
  // exchange and reports an unchanged response instead of a verdict. (#754: an
  // unchanged known write is itself reviewable work, so it is not used here.)
  await f.start("look at the story without changing it");
  const readInput = { command: "cat story.txt" };
  await trigger(f.rt.hooks, "tool_call", { toolName: "bash", toolCallId: "story-read", input: readInput }, f.rt.ctx);
  await trigger(f.rt.hooks, "tool_result", { toolName: "bash", toolCallId: "story-read", input: readInput,
    result: { content: [{ type: "text", text: afterTransition }] } }, f.rt.ctx);
  const realSync = bundle.syncReviewWindowArtifacts;
  let armed = false;
  t.mock.method(bundle, "syncReviewWindowArtifacts", async (...args: Parameters<typeof realSync>) => {
    const result = await realSync(...args);
    if (!armed) {
      armed = true;
      // Newer work arms another exchange while the unchanged settlement sits
      // between its completed exchange and its close decision.
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    }
    return result;
  });
  await f.settle();

  assert.ok(armed, "the unchanged settlement passed through the window's artifact synchronization");
  const after = await f.restore();
  assert.ok(after?.reviewWindow,
    "the unchanged settlement never closes a window newer work took over");
  assert.ok(after.reviewWindow.activeExchange, "and the newer exchange stays live on it");
  assert.equal(after.reviewWindow.reviewHistory.length, 1, "and nothing was recorded for the unchanged run");
});

/**
 * #758 (review pass 4): guarding the recording is not enough. The recorded verdict
 * arms a response exchange, and that exchange — not the window — authorizes the
 * durable dispatch. If newer work replaces it while the `dispatching` record is
 * being saved, the record is cancelled and the obsolete feedback is never steered
 * into the model's newer context.
 */
test("an automatic review transmission is cancelled when its response exchange is replaced during the dispatch persistence", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);

  const sentBefore = f.rt.sent.length;
  // The recording hands this test the live state, so the replacement is exact:
  // the response exchange this verdict armed is completed and a newer one armed.
  let live: ReviewGateState | undefined;
  const realRecord = gateState.recordReviewerFeedbackAndArmExchange;
  t.mock.method(gateState, "recordReviewerFeedbackAndArmExchange", (...args: Parameters<typeof realRecord>) => {
    live = args[0];
    return realRecord(...args);
  });
  let replaced = false;
  const realRename = fsp.rename;
  // The sidecar publication is the await inside which the `dispatching` record
  // becomes durable; the replacement lands there, after the claim was written and
  // before anything was handed to the transport.
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
    if (!replaced && String(args[0]).includes(".pi-review-gate-state.json.tmp.")) {
      const body = await readFile(String(args[0]), "utf8").catch(() => "");
      if (body.includes('"kind":"review_transmission"') && body.includes('"status":"dispatching"')) {
        replaced = true;
        const window = live?.reviewWindow;
        assert.ok(window && live, "the recorded verdict left a live window");
        completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
        beginAgentRun(live!);
      }
    }
    return await realRename(...args);
  });
  await f.settle();

  assert.ok(replaced, "the replacement landed while the dispatching record was being persisted");
  assert.equal(f.rt.sent.length, sentBefore, "no obsolete reviewer feedback reached the model");
  const after = await f.restore();
  assert.equal(after?.reviewWindow?.reviewHistory.length, 1, "the verdict itself stays recorded");
  const root = join(f.cwd, "..");
  const sidecarName = (await readdir(root)).find((name) => name.endsWith(".pi-review-gate-state.json"));
  assert.ok(sidecarName !== undefined, "the session sidecar exists");
  const saved = JSON.parse(await readFile(join(root, sidecarName!), "utf8")) as {
    state?: { pendingModelDeliveries?: Array<{ kind?: string; status?: string; diagnostic?: string }> };
  };
  const deliveries = saved.state?.pendingModelDeliveries ?? [];
  const transmission = deliveries.find((delivery) => delivery.kind === "review_transmission");
  assert.ok(transmission !== undefined, `the transmission record exists: ${JSON.stringify(deliveries)}`);
  assert.equal(transmission.status, "cancelled", "the dispatch is cancelled, never left dispatching or uncertain");
  assert.match(transmission.diagnostic ?? "", /originating review window changed/);
});

/**
 * #758 (review pass 4): the review sequence is read before the bundle is written,
 * so an overlapping Pi review of the same window can bind the same numbered
 * invocation directory and the same `current`/`REVIEW.md` root while the first is
 * still awaiting I/O. One Pi review at a time owns the window's bundle for the
 * whole run; the overlapping attempt is refused before it mutates anything and can
 * be retried once the owner settles.
 */
/**
 * #758 (review pass 1): a transport refusal puts a guarded automatic transmission
 * back to `queued`, and the live ownership callback does not survive a restart.
 * The record carries the window and response exchange it belongs to, so a resumed
 * session re-authorizes it against the restored window and cancels obsolete
 * feedback instead of steering the model with it.
 */
/**
 * #758 (review pass 3): the live path carried the same race as recovery. A
 * replacement `session_start` advances this runtime's restore epoch before
 * initialization replaces the window, so while the `dispatching` record is being
 * saved the window object and the response exchange both still look current. The
 * settlement is bound to the session generation it started in, and that binding is
 * what durable dispatch consults after persistence, immediately before sending.
 */
test("an automatic review transmission is cancelled when a new session starts during its dispatch persistence", { timeout: 90000 }, async (t) => {
  let starts = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
  const f = await fixture(t, true, "pass", {
    gated: true,
    activateDependencies: {
      sessionStartInitializationTestBarrier: async () => {
        starts += 1;
        // The session's own start runs to completion; the replacement one parks
        // just after it advanced this runtime's restore epoch.
        if (starts >= 2) await barrier;
      },
    },
  });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  const sentBefore = f.rt.sent.length;
  let restarted = false;
  let nested: Promise<unknown> = Promise.resolve();
  const realRename = fsp.rename;
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
    if (!restarted && String(args[0]).includes(".pi-review-gate-state.json.tmp.")) {
      const body = await readFile(String(args[0]), "utf8").catch(() => "");
      if (body.includes('"kind":"review_transmission"') && body.includes('"status":"dispatching"')) {
        restarted = true;
        // Runs synchronously up to the barrier, so the epoch is already this
        // session's successor while the live dispatch is still mid-save.
        nested = Promise.resolve(trigger(f.rt.hooks, "session_start", { type: "session_start", reason: "resume" }, f.rt.ctx));
      }
    }
    return await realRename(...args);
  });
  const queuedInput = "held input from the superseded settlement";
  // Submit after recording, but before dispatch. Earlier input now interrupts
  // the reviewer, leaving no transmission for this ownership test.
  const notify = f.rt.ctx.ui.notify;
  let heldBeforeDispatch = false;
  t.mock.method(f.rt.ctx.ui, "notify", async (message: string) => {
    notify(message);
    if (!message.startsWith("review gate: passed")) return;
    await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: queuedInput }, f.rt.ctx);
    heldBeforeDispatch = (await f.restore())?.queuedUserInputsDuringReview.includes(queuedInput) === true;
  });
  let settling: Promise<unknown> | undefined;
  try {
    settling = Promise.resolve(f.settle());
    await waitForFile(f.started);
    await writeFile(f.release, "");
    await settling;
    assert.ok(heldBeforeDispatch, "input is held before dispatch");
    assert.ok(restarted, "the replacement start landed while the dispatching record was being persisted");
    await waitForCondition(() => starts >= 2);
    assert.equal(f.rt.sent.length, sentBefore, "no reviewer feedback is steered by a superseded session generation");
    const after = await f.restore();
    assert.ok(after?.queuedUserInputsDuringReview.includes(queuedInput), "the superseded settlement leaves held input queued");
    const transmission = (after?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
    assert.ok(transmission !== undefined, "the transmission record exists");
    assert.equal(transmission.status, "cancelled", "the dispatch is cancelled, never left dispatching or uncertain");
    assert.match(transmission.diagnostic ?? "", /originating review window changed/);
  } finally {
    releaseBarrier();
    await writeFile(f.release, "");
    await settling?.catch(() => undefined);
    await nested;
  }
});

test("switching sessions during a cancellation notice preserves the replacement review and queued input", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  const replacementFile = join(f.cwd, "..", "replacement.jsonl");
  await writeFile(replacementFile, "");
  const replacement = createSessionRuntime("replacement-during-cancel", replacementFile, f.cwd);
  const store = new SessionStateStore({ sessionId: "replacement-during-cancel", sessionFile: replacementFile, cwd: f.cwd });
  const queuedInput = "held by the replacement review";
  let switched = false;
  let replacementSettlement: Promise<void> | undefined;
  let noticeFailure: unknown;
  const notify = f.rt.ctx.ui.notify;
  t.mock.method(f.rt.ctx.ui, "notify", async (message: string) => {
    notify(message);
    if (switched || !message.startsWith("review gate: review cancelled;")) return;
    switched = true;
    try {
      await trigger(f.rt.hooks, "session_start", { type: "session_start", reason: "new" }, replacement.ctx);
      await rm(f.started, { force: true });
      await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "edit in the replacement session" }, replacement.ctx);
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, replacement.ctx);
      await f.edit("replacement-write", "replacement session edit\n");
      replacementSettlement = triggerAgentEnd(f.rt.hooks, { messages: [{ role: "assistant", content: "replacement edit" }] }, replacement.ctx);
      await waitForFile(f.started);
      // Keep the replacement review running while the old settlement exits.
      await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "rpc", text: queuedInput }, replacement.ctx);
    } catch (error) { noticeFailure = error; }
  });
  let originalSettlement: Promise<void> | undefined;
  try {
    await f.initGit(true);
    await f.startSession();
    await f.start("edit in the original session");
    await f.edit("original-write", afterTransition);
    originalSettlement = f.settle();
    await waitForFile(f.started);
    await f.rt.commands.get("review-cancel")!("", f.rt.ctx);
    await originalSettlement;
    if (noticeFailure !== undefined) throw noticeFailure;
    assert.ok(switched && replacementSettlement, "the switch and new review ran inside the cancellation notice");
    const restored = (await store.restore(f.cwd, { agentDir: testAgentDir, sessionId: "replacement-during-cancel" }))?.state;
    assert.ok(restored && restored.queuedUserInputsDuringReview.includes(queuedInput));
    assert.ok(restored.pendingModelDeliveries.some((delivery) => delivery.kind === "queued_user_input"
      && delivery.message === queuedInput && delivery.status === "queued"), "the old settlement did not cancel the new delivery");
    assert.ok(!f.rt.sent.some((entry) => entry.message === queuedInput));
    const nextInput = "still held after the old settlement exits";
    await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "rpc", text: nextInput }, replacement.ctx);
    const stillHeld = (await store.restore(f.cwd, { agentDir: testAgentDir, sessionId: "replacement-during-cancel" }))?.state;
    assert.ok(stillHeld?.queuedUserInputsDuringReview.includes(nextInput), "the replacement review still owns input hold");
  } finally {
    await writeFile(f.release, "");
    await originalSettlement?.catch(() => undefined);
    await replacementSettlement?.catch(() => undefined);
  }
});

test("a restored automatic transmission whose response exchange was replaced is cancelled, never sent", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);

  let live: ReviewGateState | undefined;
  const realRecord = gateState.recordReviewerFeedbackAndArmExchange;
  t.mock.method(gateState, "recordReviewerFeedbackAndArmExchange", (...args: Parameters<typeof realRecord>) => {
    live = args[0];
    return realRecord(...args);
  });
  // The transport is unavailable, so the durable record is established and then
  // returned to `queued` — the state a restart can meet.
  delete (f.rt.pi as unknown as { sendUserMessage?: unknown }).sendUserMessage;
  await f.settle();

  const queued = await f.restore();
  const window = queued?.reviewWindow;
  assert.ok(window, "the pass left the review window open");
  const response = window.activeExchange;
  assert.ok(response, "the recorded verdict armed a response exchange");
  const record = (queued?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  assert.ok(record, `the automatic transmission is durable: ${JSON.stringify(queued?.pendingModelDeliveries)}`);
  assert.equal(record.status, "queued", "the refused transport left the record queued");
  assert.deepEqual(record.reviewContext, { windowId: window.id, exchangeSequence: response.sequence },
    "the record names the review context it belongs to");

  // Newer work replaces that response exchange before the session ends.
  assert.ok(live, "the recording handed this test the live state");
  completeActiveExchange(live.reviewWindow!, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
  beginAgentRun(live);
  const newer = live.reviewWindow!.activeExchange!;
  assert.notEqual(newer.sequence, response.sequence, "a newer response exchange is live");
  await trigger(f.rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, f.rt.ctx);
  const saved = await f.restore();
  const savedRecord = (saved?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  assert.deepEqual(savedRecord?.reviewContext, { windowId: window.id, exchangeSequence: response.sequence },
    "the queued record is persisted with its original identity");
  assert.equal(saved?.reviewWindow?.activeExchange?.sequence, newer.sequence,
    "and the window it belongs to now carries a newer exchange");

  // Resume: recovery must re-authorize the queued record against the restored
  // window, and cancel it without a send.
  const resumed = createSessionRuntime(sessionId, f.sessionFile, f.cwd);
  await activate(resumed.pi);
  await trigger(resumed.hooks, "session_start", { type: "session_start", reason: "resume" }, resumed.ctx);
  assert.equal(resumed.sent.length, 0, "the obsolete reviewer feedback never reached the model");
  const after = await f.restore();
  const recovered = (after?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  assert.equal(recovered?.status, "cancelled", "the stale queued record is cancelled on recovery");
  assert.match(recovered?.diagnostic ?? "", /originating review window changed/);

  await trigger(resumed.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, resumed.ctx);
});

/**
 * #758: the recovered check re-authorizes, it does not suppress. A queued automatic
 * transmission whose response exchange is still live is sent exactly as before.
 */
test("a restored automatic transmission whose response exchange is still live is sent on recovery", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  delete (f.rt.pi as unknown as { sendUserMessage?: unknown }).sendUserMessage;
  await f.settle();

  const queued = await f.restore();
  const record = (queued?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  const response = queued?.reviewWindow?.activeExchange;
  assert.ok(record && response, "the pass left a queued transmission and its response exchange");
  assert.deepEqual(record.reviewContext, { windowId: queued?.reviewWindow?.id, exchangeSequence: response.sequence });
  await trigger(f.rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, f.rt.ctx);

  const resumed = createSessionRuntime(sessionId, f.sessionFile, f.cwd);
  await activate(resumed.pi);
  await trigger(resumed.hooks, "session_start", { type: "session_start", reason: "resume" }, resumed.ctx);
  assert.equal(resumed.sent.length, 1, "the still-owned feedback is steered once");
  const after = await f.restore();
  const recovered = (after?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  assert.equal(recovered?.status, "delivered", "the sidecar records handoff after shutdown removed the bundle");
  assert.doesNotMatch(resumed.notices.join("\n"), /could not be recovered|is uncertain/);

  await trigger(resumed.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, resumed.ctx);
});

/**
 * #758 (review pass 2): the window and exchange numbers are not the whole
 * authority. A replacement `session_start` advances this runtime's restore epoch
 * before it swaps the restored window, so a recovered dispatch can still see
 * matching numbers for a session that is no longer the current generation.
 * Recovery re-checks its own restore generation after the `dispatching` claim is
 * persisted, immediately before anything is handed to the transport.
 */
test("a recovered automatic transmission is cancelled when a new session starts during its dispatch persistence", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  delete (f.rt.pi as unknown as { sendUserMessage?: unknown }).sendUserMessage;
  await f.settle();

  const queued = await f.restore();
  const window = queued?.reviewWindow;
  const response = window?.activeExchange;
  const record = (queued?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
  assert.ok(record && window && response, "the pass left a queued transmission and its response exchange");
  assert.deepEqual(record.reviewContext, { windowId: window.id, exchangeSequence: response.sequence });
  await trigger(f.rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, f.rt.ctx);

  let starts = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
  const resumed = createSessionRuntime(sessionId, f.sessionFile, f.cwd);
  await activate(resumed.pi, {
    sessionStartInitializationTestBarrier: async () => {
      starts += 1;
      // The first start runs to completion; the replacement one parks just after
      // it advanced this runtime's restore epoch.
      if (starts >= 2) await barrier;
    },
  });
  let restarted = false;
  let nested: Promise<unknown> = Promise.resolve();
  const realRename = fsp.rename;
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
    if (!restarted && String(args[0]).includes(".pi-review-gate-state.json.tmp.")) {
      const body = await readFile(String(args[0]), "utf8").catch(() => "");
      if (body.includes('"kind":"review_transmission"') && body.includes('"status":"dispatching"')) {
        restarted = true;
        // Runs synchronously up to the barrier, so the epoch is already this
        // session's successor while the outer dispatch is still mid-persist.
        nested = Promise.resolve(trigger(resumed.hooks, "session_start", { type: "session_start", reason: "resume" }, resumed.ctx));
      }
    }
    return await realRename(...args);
  });
  try {
    await trigger(resumed.hooks, "session_start", { type: "session_start", reason: "resume" }, resumed.ctx);
    assert.ok(restarted, "the replacement start landed while the dispatching record was being persisted");
    await waitForCondition(() => starts >= 2);
    assert.equal(resumed.sent.length, 0, "no reviewer feedback is steered by a superseded restore generation");
    const after = await f.restore();
    const recovered = (after?.pendingModelDeliveries ?? []).find((entry) => entry.kind === "review_transmission");
    assert.equal(recovered?.status, "cancelled", "the record is cancelled for the replaced session generation");
    assert.match(recovered?.diagnostic ?? "", /originating review window changed/);
  } finally {
    releaseBarrier();
    await nested;
    await trigger(resumed.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, resumed.ctx);
  }
});

test("an overlapping /review-now never publishes into the bundle an automatic review owns", { timeout: 90000 }, async (t) => {
  // Every await this fixture can stall on is bounded, and both fixture gates (the
  // paused bundle creation and the gated reviewer) are always opened, so a missing
  // guard fails this test instead of hanging it.
  const withDeadline = async <T>(label: string, promise: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const f = await fixture(t, true, "pass", { gated: true });
  // The live state, so the exchange facts are read where they actually live.
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  let gatesOpened = false;
  const openGates = async (): Promise<void> => {
    if (gatesOpened) return;
    gatesOpened = true;
    release();
    await writeFile(f.release, "");
  };
  t.after(async () => { await openGates(); });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  const realCreate = bundle.createReviewBundle;
  let bundleDir: string | undefined;
  let creates = 0;
  let holdNext = false;
  t.mock.method(bundle, "createReviewBundle", async (...args: Parameters<typeof realCreate>) => {
    creates += 1;
    if (holdNext) {
      holdNext = false;
      await withDeadline("the paused bundle creation was never released", held, 20000);
    }
    const created = await realCreate(...args);
    bundleDir = created.dir;
    return created;
  });
  try {
    await writeFile(f.release, "");
    await withDeadline("the first automatic review never settled", f.settle(), 30000);
    assert.ok(bundleDir !== undefined, "the first review created the window's bundle");
    const reviewsDir = join(bundleDir, "reviews");
    const before = (await readdir(reviewsDir)).sort();
    assert.ok(before.length >= 1, "the first review left its numbered invocation");
    const currentBefore = await readFile(join(bundleDir, "REVIEW.md"), "utf8");

    // The automatic Git-loss review commits its gap, then pauses creating its own
    // invocation directory. With no live exchange, a manual review of the same
    // window would otherwise bind the same sequence and overwrite this bundle.
    await f.start("edit the story again");
    await f.edit("story-write", `${afterTransition} again\n`);
    await rm(join(f.cwd, ".git"), { recursive: true, force: true });
    await assert.rejects(f.git("rev-parse", "--show-toplevel"), "the Git metadata really is gone");
    holdNext = true;
    const settle = withDeadline("the automatic Git-loss review never settled", f.settle(), 40000);
    await waitForCondition(() => creates >= 2);

    const review = f.rt.commands.get("review-now")?.("", f.rt.pi);
    assert.ok(review, "the manual review command exists");
    await assert.rejects(
      withDeadline("the overlapping /review-now never returned", Promise.resolve(review), 20000),
      /already has a review in progress/,
      "the overlapping attempt is refused before it can touch the window or the bundle",
    );

    assert.deepEqual((await readdir(reviewsDir)).sort(), before,
      "the refused attempt created no invocation directory");
    assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), currentBefore,
      "and changed no current bundle metadata");

    const restoredWindow = (await f.restore())?.reviewWindow;
    assert.ok(restoredWindow?.baseline && restoredWindow.bundleDir === bundleDir);
    assert.notEqual(restoredWindow, live?.reviewWindow, "restoring creates a different window object");
    const restoredSequence = restoredWindow.nextReviewSequence;
    await assert.rejects(withDeadline("the restored bundle collision never returned", runReview({
      cwd: f.cwd, request: "review the restored window", before: restoredWindow.baseline,
      window: restoredWindow, config: reviewerConfig(join(f.cwd, "restored-reviewer-marker")),
      allowGitBaselineReplacement: true,
    }), 20000), /already has a review in progress/);
    assert.equal(restoredWindow.nextReviewSequence, restoredSequence);
    assert.deepEqual((await readdir(reviewsDir)).sort(), before, "the restored object could not write its shared bundle");
    assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), currentBefore);

    // A reviewer question shares that bundle too: it reads the same window
    // sequence and rewrites the same `REVIEW.md` and manifest the
    // in-flight review's reviewer is directed to read, while its own answer lives
    // in a separate `questions/` directory that protects none of them.
    const questionsDir = join(bundleDir, "questions");
    const questionsBefore = await readdir(questionsDir).catch(() => []);
    const manifestBefore = await readFile(join(bundleDir, "manifest.json"), "utf8");
    const currentDir = dirname(join(bundleDir, JSON.parse(manifestBefore).current.evidence));
    const currentBeforeEntries = (await readdir(currentDir)).sort();
    const question = f.rt.commands.get("ask-reviewer")?.("is the story fine?", f.rt.pi);
    assert.ok(question, "the reviewer question command exists");
    await withDeadline("the overlapping /ask-reviewer never returned", Promise.resolve(question), 20000);
    assert.match(f.rt.notices.join("\n"), /already has a review in progress/,
      `the overlapping question is refused instead of overwriting the in-flight review's evidence: ${JSON.stringify(f.rt.notices.slice(-6))}`);
    assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), currentBefore,
      "the refused question left the review's entrypoint untouched");
    assert.equal(await readFile(join(bundleDir, "manifest.json"), "utf8"), manifestBefore,
      "and its manifest");
    assert.deepEqual((await readdir(currentDir)).sort(), currentBeforeEntries,
      "and the current evidence the reviewer reads");
    assert.deepEqual((await readdir(questionsDir).catch(() => [])).sort(), questionsBefore.sort(),
      "and published no question of its own");

    // A paused turn settles through the same bundle: it completes an exchange and
    // rewrites the index the in-flight reviewer follows. It runs from
    // agent_settled, so instead of being refused (#1079) it waits for the owner.
    await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
    // A live exchange for the paused settlement to complete, armed while the
    // review still owns the bundle.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    const activeBefore = live?.reviewWindow?.activeExchange?.sequence;
    const exchangesBefore = live?.reviewWindow?.exchanges.length;
    assert.ok(activeBefore !== undefined, "the paused settlement has a live exchange to complete");
    let pausedDone = false;
    let pausedError: unknown;
    const pausedSettle = f.settle().then(() => { pausedDone = true; }, (error: unknown) => { pausedDone = true; pausedError = error; });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(pausedError, undefined, `the paused settlement threw out of agent_settled: ${String(pausedError)}`);
    assert.equal(pausedDone, false, "the paused settlement waits while the automatic review owns the window");
    await f.rt.commands.get("review-unpause")?.("", f.rt.ctx);
    assert.equal(live?.reviewWindow?.activeExchange?.sequence, activeBefore,
      "the window's active exchange is left intact while it waits");
    assert.equal(live?.reviewWindow?.exchanges.length, exchangesBefore,
      "and no exchange was completed against the owner's bundle");
    assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), currentBefore,
      "the waiting paused settlement left the review's entrypoint untouched");
    assert.equal(await readFile(join(bundleDir, "manifest.json"), "utf8"), manifestBefore,
      "and its manifest");
    assert.deepEqual((await readdir(currentDir)).sort(), currentBeforeEntries,
      "and the current evidence the reviewer reads");

    release();
    await settle;
    const during = (await readdir(reviewsDir)).sort();
    assert.ok(during.length > before.length,
      `the automatic owner published its own invocation: ${JSON.stringify(during)}`);
    await withDeadline("the paused settlement never settled after the owner released", pausedSettle, 20000);
    assert.equal(pausedError, undefined, `the paused settlement failed after the owner released: ${String(pausedError)}`);
    assert.ok(live?.reviewWindow?.exchanges.some((exchange) => exchange.sequence === activeBefore),
      "once the owner released, the paused settlement completed its exchange");
    assert.notEqual(live?.reviewWindow?.activeExchange?.sequence, activeBefore, "which is no longer active");

    // Retried after the owner settled, the same manual review gets its own invocation.
    await f.edit("story-write", `${afterTransition} again\nand again\n`);
    await writeFile(f.release, "");
    await withDeadline("the retried /review-now never returned",
      Promise.resolve(f.rt.commands.get("review-now")?.("", f.rt.pi)), 30000);
    const after = (await readdir(reviewsDir)).sort();
    assert.ok(after.length > during.length,
      `the retry gets its own invocation: ${JSON.stringify(after)}`);

    // Released, the same question runs against the settled bundle.
    await withDeadline("the retried /ask-reviewer never returned",
      Promise.resolve(f.rt.commands.get("ask-reviewer")?.("is the story fine now?", f.rt.pi)), 30000);
    const questionsAfter = await readdir(questionsDir).catch(() => []);
    assert.ok(questionsAfter.length > questionsBefore.length,
      `the retried question publishes after the owner settles: ${JSON.stringify(questionsAfter)}`);
    assert.doesNotMatch(f.rt.notices.slice(-3).join("\n"), /already has a review in progress/,
      `and is no longer refused: ${JSON.stringify(f.rt.notices.slice(-4))}`);
  } finally {
    await openGates();
  }
});

/** Bounded wait for a fixture promise, so a missing guard fails instead of hanging. */
async function withinDeadline<T>(label: string, promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Observe a settlement without awaiting it: whether it finished, and how. */
function observeSettlement(promise: Promise<void>) {
  const observed: { done: boolean; error?: unknown; promise: Promise<void> } = { done: false, promise: Promise.resolve() };
  observed.promise = promise.then(
    () => { observed.done = true; },
    (error: unknown) => { observed.done = true; observed.error = error; },
  );
  return observed;
}

/**
 * #1079: Pi checks its settlement-emission guard only at prompt entry, so a run
 * that started while the previous run's `agent_settled` handler was still
 * awaiting can reach its own `agent_settled` while that handler — here an
 * automatic review held at its reviewer — still owns the review window. A paused
 * settlement there used to throw the window collision out of `agent_settled` as
 * an uncaught extension error. It now waits for the owner and then settles the
 * same exchange exclusively.
 */
test("a paused settlement waits for an automatic review that owns its window instead of throwing out of agent_settled", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  // Opened even when an assertion fails; the fixture root may already be gone.
  t.after(async () => { await writeFile(f.release, "").catch(() => undefined); });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);

  // Run A settles with automatic review on; its reviewer is held in flight, so
  // A's agent_settled handler owns the window.
  const first = observeSettlement(f.settle());
  await withinDeadline("the automatic reviewer never started", waitForFile(f.started), 30000);
  const bundleDir = live?.reviewWindow?.bundleDir;
  assert.ok(bundleDir, "the automatic review created the window's bundle before its reviewer launched");
  const reviewBefore = await readFile(join(bundleDir, "REVIEW.md"), "utf8");
  const manifestBefore = await readFile(join(bundleDir, "manifest.json"), "utf8");

  // Run B started before A's handler finished, under /review-pause.
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  const window = live?.reviewWindow;
  const active = window?.activeExchange;
  assert.ok(window && active, "run B armed a live exchange for its paused settlement to complete");
  const exchangesBefore = window.exchanges.length;
  const paused = observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "paused turn", usage: { input: 11, output: 7, totalTokens: 18 } }],
  }, f.rt.ctx));

  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(paused.error, undefined, `the paused settlement threw out of agent_settled: ${String(paused.error)}`);
  assert.equal(paused.done, false, "the paused settlement waits while the automatic review owns the window");
  assert.equal(first.done, false, "the automatic review is still held at its reviewer");
  assert.equal(window.activeExchange, active, "the window's active exchange is left intact while it waits");
  assert.equal(window.exchanges.length, exchangesBefore, "and nothing is completed against the owner's bundle");
  assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), reviewBefore, "the owner's entrypoint is untouched");
  assert.equal(await readFile(join(bundleDir, "manifest.json"), "utf8"), manifestBefore, "and its manifest");

  await writeFile(f.release, "");
  await withinDeadline("the automatic review never settled", first.promise, 30000);
  await withinDeadline("the paused settlement never settled after the owner released", paused.promise, 30000);
  assert.equal(first.error, undefined, `the automatic review settlement failed: ${String(first.error)}`);
  assert.equal(paused.error, undefined, `the paused settlement failed: ${String(paused.error)}`);
  const completed = window.exchanges.find((exchange) => exchange.sequence === active.sequence);
  assert.ok(completed, "after the owner released, the paused settlement completed run B's exchange");
  assert.notEqual(window.activeExchange?.sequence, active.sequence, "which is no longer active");
  assert.equal(completed.actingUsage?.outputTokens, 7, "with run B's own acting usage");
  const manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as { exchangeSequences?: number[] };
  assert.ok(manifest.exchangeSequences?.includes(active.sequence), "and published it into the bundle only after the owner left");
  assert.doesNotMatch(f.rt.notices.join("\n"), /already has a review in progress/, "no collision is surfaced");
  assert.equal(await f.calls(), "1", "the paused settlement launched no reviewer of its own");
});

/**
 * #1079: a paused settlement waiting on another owner must not outlive its
 * session. The owner here is a review of a restored window object that shares
 * the live window's bundle and is not tied to the session, so session shutdown
 * never releases it: the waiter has to notice the session ended by itself.
 */
test("a paused settlement waiting on a window owner returns without settling when its session ends", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  // Opened even when an assertion fails; the fixture root may already be gone.
  t.after(async () => { await writeFile(f.release, "").catch(() => undefined); });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  await writeFile(f.release, "");
  await withinDeadline("the first automatic review never settled", f.settle(), 30000);

  await f.start("edit the story again");
  await f.edit("story-write", `${afterTransition} again\n`);
  const window = live?.reviewWindow;
  const active = window?.activeExchange;
  assert.ok(window?.bundleDir && active, "the live window has a bundle and a run exchange");
  const bundleDir = window.bundleDir;
  const restoredWindow = (await f.restore())?.reviewWindow;
  assert.ok(restoredWindow?.baseline && restoredWindow.bundleDir === window.bundleDir && window.reviewConfig);
  assert.notEqual(restoredWindow, window, "restoring creates a different window object over the same bundle");
  await rm(f.release, { force: true });
  await rm(f.started, { force: true });
  const owner = observeSettlement(runReview({
    cwd: f.cwd, request: "review the restored window", before: restoredWindow.baseline,
    window: restoredWindow, config: window.reviewConfig, allowGitBaselineReplacement: true,
  }).then(() => undefined));
  await withinDeadline("the restored-window reviewer never started", waitForFile(f.started), 30000);
  const reviewBefore = await readFile(join(bundleDir, "REVIEW.md"), "utf8");
  const manifestBefore = await readFile(join(bundleDir, "manifest.json"), "utf8");
  const exchangesBefore = window.exchanges.length;

  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  const paused = observeSettlement(f.settle());
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(paused.error, undefined, `the paused settlement threw out of agent_settled: ${String(paused.error)}`);
  assert.equal(paused.done, false, "the paused settlement waits while the restored-window review owns the bundle");
  assert.equal(window.activeExchange, active, "the waiting settlement leaves the active exchange intact");
  assert.equal(window.exchanges.length, exchangesBefore, "and completes nothing");
  assert.equal(await readFile(join(bundleDir, "REVIEW.md"), "utf8"), reviewBefore, "the owner's entrypoint is untouched");
  assert.equal(await readFile(join(bundleDir, "manifest.json"), "utf8"), manifestBefore, "and its manifest");

  // Shutdown retires the session's bundle and never reaches the restored
  // owner, which keeps its claim: only the waiter's own liveness check can end it.
  await trigger(f.rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, f.rt.ctx);
  await withinDeadline("the paused settlement outlived its session", paused.promise, 10000);
  assert.equal(paused.error, undefined, `the abandoned paused settlement threw: ${String(paused.error)}`);
  assert.equal(owner.done, false, "the owner was still holding the bundle when the waiter returned");
  assert.equal(window.activeExchange, active, "the abandoned settlement leaves the active exchange intact");
  assert.equal(window.exchanges.length, exchangesBefore, "and completes nothing");
  for (const [file, content] of [["REVIEW.md", reviewBefore], ["manifest.json", manifestBefore]] as const) {
    const now = await readFile(join(bundleDir, file), "utf8").catch(() => undefined);
    assert.ok(now === undefined || now === content, `the abandoned settlement published no ${file}`);
  }

  await writeFile(f.release, "");
  await withinDeadline("the restored-window review never settled", owner.promise, 30000);
  assert.equal(window.activeExchange, active, "the exchange is still active for a later settlement");
  assert.equal(window.exchanges.length, exchangesBefore, "and the abandoned settlement never resumed");
});

/**
 * #1079: a run that starts while the previous run's paused settlement is still
 * in flight shares that run's active exchange (arming never replaces a live
 * one). Completing it from the older settlement would slice the newer run's
 * partial evidence into it, orphan the rest, and lose the newer run's usage, so
 * the older settlement defers: the newer run's settlement completes one
 * exchange with both runs' evidence, requests, and acting usage.
 */
for (const newerAlreadySettling of [false, true]) test(`a paused settlement overtaken by a newer run defers its shared exchange to that run's settlement${newerAlreadySettling ? ", which is already waiting for it" : ""}`, { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  t.after(() => releaseHold());
  let holdNext = false;
  let held = false;
  const realAfter = reviewCheckpoint.captureReviewAfterCheckpoint;
  t.mock.method(reviewCheckpoint, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    if (holdNext) {
      holdNext = false;
      held = true;
      await withinDeadline("the held paused settlement was never released", hold, 20000);
    }
    return await realAfter(...args);
  });
  await f.initGit(true);
  await f.startSession();
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("first paused request");
  await f.edit("a-write", afterTransition);
  const window = live?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  const exchangesBefore = window.exchanges.length;

  holdNext = true;
  const first = observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run A", usage: { input: 11, output: 7, totalTokens: 18 } }],
  }, f.rt.ctx));
  await withinDeadline("run A's paused settlement never reached its after-checkpoint",
    waitForCondition(() => held), 20000);

  // Run B starts while A's settlement is mid-flight and records its own work.
  await f.start("second request during settlement");
  assert.equal(window.activeExchange, shared, "run B shares run A's still-active exchange");
  await f.write("b-write", "b.txt", "written by run B\n");
  const settleSecond = () => observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run B", usage: { input: 5, output: 3, totalTokens: 8 } }],
  }, f.rt.ctx));
  // The exact #1079 overlap: run B has already consumed its own usage and waits
  // for run A's claim when run A defers, so run A's usage must still reach it.
  let second = newerAlreadySettling ? settleSecond() : undefined;
  if (second) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(second.done, false, `run B waits for run A's claim: ${String(second.error)}`);
    assert.equal(window.activeExchange, shared, "and completes nothing meanwhile");
  }
  releaseHold();
  await withinDeadline("run A's paused settlement never returned", first.promise, 20000);
  assert.equal(first.error, undefined, `run A's settlement threw: ${String(first.error)}`);
  if (!second) {
    assert.equal(window.activeExchange, shared, "run A deferred: the shared exchange stays active for run B");
    assert.equal(window.exchanges.length, exchangesBefore, "and run A completed nothing");
    second = settleSecond();
  }
  await withinDeadline("run B's paused settlement never returned", second.promise, 20000);
  assert.equal(second.error, undefined, `run B's settlement threw: ${String(second.error)}`);
  const completed = window.exchanges.slice(exchangesBefore);
  assert.equal(completed.length, 1, "exactly one exchange was completed for both runs");
  const exchange = completed[0]!;
  assert.equal(exchange.sequence, shared.sequence);
  assert.equal(window.activeExchange, undefined, "and nothing is left active");
  const paths = exchange.evidenceEvents.filter((event) => event.phase === "tool_call").flatMap((event) => event.candidatePaths);
  assert.ok(paths.some((path) => path.endsWith("story.txt")), `run A's tool evidence is in it: ${JSON.stringify(paths)}`);
  assert.ok(paths.some((path) => path.endsWith("b.txt")), `and run B's: ${JSON.stringify(paths)}`);
  const requests = exchange.userRequests.map((request) => request.text);
  assert.ok(requests.includes("first paused request") && requests.includes("second request during settlement"),
    `with both runs' requests: ${JSON.stringify(requests)}`);
  assert.equal(exchange.actingUsage?.inputTokens, 16, "and both runs' acting usage");
  assert.equal(exchange.actingUsage?.outputTokens, 10);
  await assert.rejects(f.calls(), { code: "ENOENT" }, "no reviewer ran while reviews were paused");
});

/**
 * #1079: usage a deferred paused settlement carries is bound to its exchange and
 * taken only by the settlement that commits that exchange. An aborted newer run
 * returns before settling anything, so it must not consume the carried usage;
 * the turn that finally commits the shared exchange records it.
 */
test("usage carried by a deferred paused settlement survives an aborted newer run and reaches the commit", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  t.after(() => releaseHold());
  let holdNext = false;
  let held = false;
  const realAfter = reviewCheckpoint.captureReviewAfterCheckpoint;
  t.mock.method(reviewCheckpoint, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    if (holdNext) {
      holdNext = false;
      held = true;
      await withinDeadline("the held paused settlement was never released", hold, 20000);
    }
    return await realAfter(...args);
  });
  await f.initGit(true);
  await f.startSession();
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("first paused request");
  await f.edit("a-write", afterTransition);
  const window = live?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  const exchangesBefore = window.exchanges.length;

  holdNext = true;
  const first = observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run A", usage: { input: 11, output: 7, totalTokens: 18 } }],
  }, f.rt.ctx));
  await withinDeadline("run A's paused settlement never reached its after-checkpoint",
    waitForCondition(() => held), 20000);
  await f.start("second request during settlement");
  assert.equal(window.activeExchange, shared, "run B shares run A's still-active exchange");
  releaseHold();
  await withinDeadline("run A's paused settlement never returned", first.promise, 20000);
  assert.equal(first.error, undefined, `run A's settlement threw: ${String(first.error)}`);
  assert.equal(window.activeExchange, shared, "run A deferred the shared exchange");

  // Run B is aborted: its settlement returns before settling anything.
  const controller = new AbortController();
  controller.abort();
  await withinDeadline("run B's aborted settlement never returned", triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run B", usage: { input: 5, output: 3, totalTokens: 8 } }],
    signal: controller.signal,
  }, f.rt.ctx), 20000);
  assert.equal(window.activeExchange, shared, "the aborted run left the shared exchange active");
  assert.equal(window.exchanges.length, exchangesBefore, "and completed nothing");

  // Run C continues the same exchange and settles it.
  await f.start("third request");
  assert.equal(window.activeExchange, shared, "run C continues the shared exchange");
  await withinDeadline("run C's paused settlement never returned", triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run C", usage: { input: 2, output: 1, totalTokens: 3 } }],
  }, f.rt.ctx), 20000);
  const completed = window.exchanges.slice(exchangesBefore);
  assert.equal(completed.length, 1, "exactly one exchange was completed");
  assert.equal(completed[0]!.sequence, shared.sequence);
  assert.equal(completed[0]!.actingUsage?.inputTokens, 13, "with run A's carried usage and run C's own");
  assert.equal(completed[0]!.actingUsage?.outputTokens, 8);
  await assert.rejects(f.calls(), { code: "ENOENT" }, "no reviewer ran while reviews were paused");
});

/** #1079: hold the next paused-settlement after-checkpoint capture until released. */
function holdNextAfterCheckpoint(t: TestContext) {
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  t.after(() => releaseHold());
  const control = { armed: false, held: false, release: () => releaseHold() };
  const realAfter = reviewCheckpoint.captureReviewAfterCheckpoint;
  t.mock.method(reviewCheckpoint, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    if (control.armed) {
      control.armed = false;
      control.held = true;
      await withinDeadline("the held paused settlement was never released", hold, 20000);
    }
    return await realAfter(...args);
  });
  return control;
}

/**
 * #1079: usage a deferred paused settlement carried is bound to its exchange, so
 * when reviews are unpaused and the newer run settles through an automatic
 * review, the review that completes the shared exchange records it too.
 */
test("an automatic review that completes a deferred paused exchange records the carried usage", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("first paused request");
  await f.edit("a-write", afterTransition);
  const window = live?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  const exchangesBefore = window.exchanges.length;

  hold.armed = true;
  const first = observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run A", usage: { input: 11, output: 7, totalTokens: 18 } }],
  }, f.rt.ctx));
  await withinDeadline("run A's paused settlement never reached its after-checkpoint",
    waitForCondition(() => hold.held), 20000);
  await f.start("second request during settlement");
  await f.write("b-write", "b.txt", "written by run B\n");
  hold.release();
  await withinDeadline("run A's paused settlement never returned", first.promise, 20000);
  assert.equal(first.error, undefined, `run A's settlement threw: ${String(first.error)}`);
  assert.equal(window.activeExchange, shared, "run A deferred the shared exchange");

  await f.rt.commands.get("review-unpause")?.("", f.rt.ctx);
  await withinDeadline("run B's automatic review never settled", triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "run B", usage: { input: 5, output: 3, totalTokens: 8 } }],
  }, f.rt.ctx), 30000);
  assert.equal(await f.calls(), "1", "run B settled through an automatic review");
  const completed = window.exchanges.slice(exchangesBefore).find((exchange) => exchange.sequence === shared.sequence);
  assert.ok(completed, "the automatic review completed the shared exchange");
  assert.equal(completed.actingUsage?.inputTokens, 16, "with run A's carried usage and run B's own");
  assert.equal(completed.actingUsage?.outputTokens, 10);
});

/**
 * #1079: /ask-reviewer pauses the running turn and asks once that turn's
 * exchange is captured at a stable boundary. When a newer run takes over the
 * exchange before the pause settlement captured it, the question is refused
 * with a retry notice instead of being asked against a moving workspace.
 */
test("a reviewer question whose pause settlement is overtaken by a newer run is refused for retry", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  let live: ReviewGateState | undefined;
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    live = args[0];
    return realBegin(...args);
  });
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const window = live?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  const exchangesBefore = window.exchanges.length;

  const question = observeSettlement(Promise.resolve(f.rt.commands.get("ask-reviewer")?.("is the story fine?", f.rt.ctx)));
  await withinDeadline("the question never steered the running turn",
    waitForCondition(() => f.rt.sent.some((entry) => /Pause implementation at this steering boundary/.test(entry.message))), 20000);
  hold.armed = true;
  const first = observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content: "paused for the question" }],
  }, f.rt.ctx));
  await withinDeadline("run A's pause settlement never reached its after-checkpoint",
    waitForCondition(() => hold.held), 20000);
  await f.start("second request during settlement");
  hold.release();
  await withinDeadline("run A's pause settlement never returned", first.promise, 20000);
  assert.equal(first.error, undefined, `run A's settlement threw out of agent_settled: ${String(first.error)}`);
  await withinDeadline("the question never returned", question.promise, 20000);
  assert.equal(question.error, undefined, `the refusal is a notice, not a command error: ${String(question.error)}`);
  assert.match(f.rt.notices.join("\n"), /newer turn started .*; retry \/ask-reviewer after it settles/,
    `the question is refused with a retry notice: ${JSON.stringify(f.rt.notices.slice(-4))}`);
  assert.equal(window.activeExchange, shared, "the shared exchange stays active for the newer run");
  assert.equal(window.exchanges.length, exchangesBefore, "and nothing was completed");
  await assert.rejects(f.calls(), { code: "ENOENT" }, "no reviewer was asked");
});

/** Capture the live gate state from the arming hook. */
function observeLiveState(t: TestContext) {
  const observed: { state?: ReviewGateState } = {};
  const realBegin = gateState.beginAgentRun;
  t.mock.method(gateState, "beginAgentRun", (...args: Parameters<typeof realBegin>) => {
    observed.state = args[0];
    return realBegin(...args);
  });
  return observed;
}

/** Settle one run with its own acting usage; `input`/`output` are token counts. */
function settleWithUsage(f: Awaited<ReturnType<typeof fixture>>, content: string, input: number, output: number) {
  return observeSettlement(triggerAgentEnd(f.rt.hooks, {
    messages: [{ role: "assistant", content, usage: { input, output, totalTokens: input + output } }],
  }, f.rt.ctx));
}

/**
 * #1138: the automatic settlement runs from agent_settled too, so meeting an
 * older paused settlement that still owns the window must not throw. It waits;
 * the older settlement defers, and the review completes the exchange with both
 * runs' usage although the older usage is carried only after the wait began.
 */
test("an automatic settlement waits for a paused settlement that owns its window and then reviews", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  const live = observeLiveState(t);
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("first paused request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  hold.armed = true;
  const first = settleWithUsage(f, "run A", 11, 7);
  await withinDeadline("run A's paused settlement never reached its after-checkpoint", waitForCondition(() => hold.held), 20000);

  await f.start("second request during settlement");
  await f.write("b-write", "b.txt", "written by run B\n");
  await f.rt.commands.get("review-unpause")?.("", f.rt.ctx);
  const second = settleWithUsage(f, "run B", 5, 3);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(second.error, undefined, `the automatic settlement threw out of agent_settled: ${String(second.error)}`);
  assert.equal(second.done, false, "the automatic settlement waits while the paused settlement owns the window");
  assert.equal(window.activeExchange, shared, "and completes nothing meanwhile");
  await assert.rejects(f.calls(), { code: "ENOENT" }, "and launches no reviewer");

  hold.release();
  await withinDeadline("run A's paused settlement never returned", first.promise, 20000);
  await withinDeadline("run B's automatic review never settled", second.promise, 30000);
  assert.equal(first.error, undefined, `run A's settlement threw: ${String(first.error)}`);
  assert.equal(second.error, undefined, `run B's settlement threw: ${String(second.error)}`);
  assert.equal(await f.calls(), "1", "run B's automatic review ran once the owner left");
  assert.equal(window.reviewHistory.at(-1)?.verdict, "pass");
  const completed = window.exchanges.filter((exchange) => exchange.sequence === shared.sequence);
  assert.equal(completed.length, 1, "the shared exchange completed exactly once");
  assert.equal(completed[0]!.actingUsage?.inputTokens, 16, "with both runs' acting usage");
  assert.equal(completed[0]!.actingUsage?.outputTokens, 10);
});

/**
 * #1138: a newer run that starts while the automatic settlement waits shares its
 * exchange. Reviewing then would judge a moving workspace, so the settlement
 * defers without a verdict and the newer run's settlement reviews for both.
 */
test("an automatic settlement overtaken while it waits for a reviewer question defers to the newer run", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  // Opened even when an assertion fails; the fixture root may already be gone.
  t.after(async () => { await writeFile(f.release, "").catch(() => undefined); });
  const live = observeLiveState(t);
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  await writeFile(f.release, "");
  await withinDeadline("the first automatic review never settled", f.settle(), 30000);
  await rm(f.release, { force: true });
  await rm(f.started, { force: true });

  // The session is idle, so the question claims the window right away.
  const question = observeSettlement(Promise.resolve(f.rt.commands.get("ask-reviewer")?.("is the story fine?", f.rt.ctx)));
  await withinDeadline("the question's reviewer never started", waitForFile(f.started), 30000);
  await f.start("second request");
  await f.edit("second-write", `${afterTransition} again\n`);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "the second run has a live exchange");
  const exchangesBefore = window.exchanges.length;
  const historyBefore = window.reviewHistory.length;
  const callsBefore = await f.calls();
  const waiting = settleWithUsage(f, "second run", 11, 7);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(waiting.error, undefined, `the automatic settlement threw out of agent_settled: ${String(waiting.error)}`);
  assert.equal(waiting.done, false, "the automatic settlement waits while the question owns the window");
  // Input typed meanwhile is held for the waiting review, as for a running one.
  await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "queued while waiting" }, f.rt.ctx);
  assert.equal(live.state?.queuedUserInputsDuringReview.length, 1);

  // A run Pi starts by itself (no user input) overtakes the waiting settlement.
  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  assert.equal(window.activeExchange, shared, "the newer run shares the live exchange");
  const noticesBefore = f.rt.notices.length;
  await writeFile(f.release, "");
  await withinDeadline("the question never returned", question.promise, 30000);
  await withinDeadline("the overtaken settlement never returned", waiting.promise, 30000);
  assert.equal(question.error, undefined, `the question failed: ${String(question.error)}`);
  assert.equal(waiting.error, undefined, `the overtaken settlement threw: ${String(waiting.error)}`);
  assert.equal(window.activeExchange, shared, "the exchange stays active for the newer run");
  assert.equal(window.exchanges.length, exchangesBefore, "nothing was completed");
  assert.equal(window.reviewHistory.length, historyBefore, "no verdict was recorded");
  assert.equal(await f.calls(), callsBefore, "no reviewer ran for the overtaken settlement");
  assert.doesNotMatch(f.rt.notices.slice(noticesBefore).join("\n"), /review gate: passed|reviewer failed|no changes/,
    "and it is never reported as a result");
  assert.equal(live.state?.queuedUserInputsDuringReview.length, 0, "queued input is released, not stranded");
  assert.ok(f.rt.sent.some((entry) => entry.message.includes("queued while waiting")), "and delivered to the model");

  await f.write("newer-write", "b.txt", "written by the newer run\n");
  const newer = settleWithUsage(f, "newer run", 5, 3);
  await withinDeadline("the newer run's review never settled", newer.promise, 30000);
  assert.equal(newer.error, undefined, `the newer run's settlement threw: ${String(newer.error)}`);
  assert.equal(window.reviewHistory.length, historyBefore + 1, "the newer run's review recorded one verdict");
  const completed = window.exchanges.slice(exchangesBefore);
  assert.equal(completed.length, 1, "for one shared exchange");
  assert.equal(completed[0]!.sequence, shared.sequence);
  assert.equal(completed[0]!.actingUsage?.inputTokens, 16, "with both runs' acting usage");
  assert.equal(completed[0]!.actingUsage?.outputTokens, 10);
});

/**
 * #1138: an automatic settlement that waits belongs to its session and to the
 * review cancellation controls: cancelling or ending the session ends the wait.
 */
for (const ending of ["review-cancel", "session shutdown"] as const) test(`an automatic settlement waiting for its window ends without a verdict on ${ending}`, { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  const live = observeLiveState(t);
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("first paused request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  hold.armed = true;
  const first = settleWithUsage(f, "run A", 11, 7);
  await withinDeadline("run A's paused settlement never reached its after-checkpoint", waitForCondition(() => hold.held), 20000);
  await f.start("second request during settlement");
  await f.rt.commands.get("review-unpause")?.("", f.rt.ctx);
  const second = settleWithUsage(f, "run B", 5, 3);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(second.error, undefined, `the automatic settlement threw out of agent_settled: ${String(second.error)}`);
  assert.equal(second.done, false, "the automatic settlement waits for the owner");

  const end = observeSettlement(Promise.resolve(ending === "review-cancel"
    ? f.rt.commands.get("review-cancel")?.("", f.rt.ctx)
    : trigger(f.rt.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, f.rt.ctx)).then(() => undefined));
  await withinDeadline("the waiting settlement did not end", second.promise, 10000);
  assert.equal(second.error, undefined, `the ended settlement threw: ${String(second.error)}`);
  assert.equal(first.done, false, "although the owner still holds the window");
  assert.equal(window.activeExchange, shared, "the exchange stays active");
  assert.equal(window.reviewHistory.length, 0, "and no verdict is recorded");
  hold.release();
  await withinDeadline("run A's paused settlement never returned", first.promise, 20000);
  await withinDeadline("the ending never finished", end.promise, 20000);
  assert.equal(end.error, undefined, String(end.error));
  await assert.rejects(f.calls(), { code: "ENOENT" }, "no reviewer ran");
});

/**
 * #1138: when the owner is a manual review that completes this turn's exchange,
 * the waiting settlement has nothing of its own to review. It must not race the
 * owner's verdict recording, throw, or close the window: it says so and leaves.
 */
test("an automatic settlement whose exchange a manual review completed while it waited reviews nothing and says so", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  const live = observeLiveState(t);
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "the run armed an exchange");
  hold.armed = true;
  const manual = observeSettlement(Promise.resolve(f.rt.commands.get("review-now")?.("", f.rt.ctx)));
  await withinDeadline("/review-now never reached its after-checkpoint", waitForCondition(() => hold.held), 20000);
  const automatic = settleWithUsage(f, "run A", 11, 7);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(automatic.error, undefined, `the automatic settlement threw out of agent_settled: ${String(automatic.error)}`);
  assert.equal(automatic.done, false, "the automatic settlement waits for the manual review");

  hold.release();
  await withinDeadline("/review-now never returned", manual.promise, 30000);
  await withinDeadline("the automatic settlement never returned", automatic.promise, 30000);
  assert.equal(manual.error, undefined, `/review-now failed: ${String(manual.error)}`);
  assert.equal(automatic.error, undefined, `the automatic settlement threw: ${String(automatic.error)}`);
  assert.equal(await f.calls(), "1", "only the manual review's reviewer ran");
  assert.equal(window.reviewHistory.length, 1, "and only its verdict was recorded");
  assert.equal(window.exchanges.filter((exchange) => exchange.sequence === shared.sequence).length, 1);
  assert.equal(live.state?.reviewWindow, window, "the window stays open");
  assert.equal(live.state?.reviewInProgress, false, "and no review is left marked in progress");
  assert.match(f.rt.notices.join("\n"), /automatic review skipped because the review window changed while it waited/);
});

/**
 * #1138: two prompts back to back, both reviewed automatically. Run B settles
 * while run A's reviewer is still running, so B waits for A, then reviews the
 * window itself. A's verdict never covers B's work, and only one reviewer runs
 * at a time.
 */
test("an automatic settlement waits for an earlier automatic review and then reviews its own run", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  const live = observeLiveState(t);
  // Opened even when an assertion fails; the fixture root may already be gone.
  t.after(async () => { await writeFile(f.release, "").catch(() => undefined); });
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const first = observeSettlement(f.settle());
  await withinDeadline("run A's reviewer never started", waitForFile(f.started), 30000);

  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  const window = live.state?.reviewWindow;
  const second = window?.activeExchange;
  assert.ok(window && second, "run B armed its own exchange while A's reviewer runs");
  await f.edit("b-write", "run B's later edit\n");
  const overlapping = settleWithUsage(f, "run B", 11, 7);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(overlapping.error, undefined, `run B's settlement threw out of agent_settled: ${String(overlapping.error)}`);
  assert.equal(overlapping.done, false, "run B's settlement waits while A's review owns the window");
  assert.equal(first.done, false, "run A's review is still held at its reviewer");
  assert.equal(window.activeExchange, second, "run B's exchange is untouched while it waits");
  assert.equal(await f.calls(), "1", "no second reviewer runs beside the first");

  await writeFile(f.release, "");
  await withinDeadline("run A's review never settled", first.promise, 30000);
  await withinDeadline("run B's review never settled", overlapping.promise, 30000);
  assert.equal(first.error, undefined, `run A's settlement failed: ${String(first.error)}`);
  assert.equal(overlapping.error, undefined, `run B's settlement failed: ${String(overlapping.error)}`);
  assert.equal(await f.calls(), "2", "run B's work got its own review");
  const completed = window.exchanges.find((exchange) => exchange.sequence === second.sequence);
  assert.equal(completed?.actingUsage?.outputTokens, 7, "run B's review completed run B's exchange with its usage");
  assert.equal(window.reviewHistory.length, 1, "only run B's verdict is recorded");
  assert.match(f.rt.notices.join("\n"), /automatic review result was not recorded because its exchange changed/,
    "and run A's superseded verdict is disclosed, not recorded");
  assert.match(await f.patch(window.reviewHistory[0]!.sequence), /^\+run B's later edit$/m, "the recorded review saw run B's edit");
  assert.equal(live.state?.reviewInProgress, false);
  assert.equal(live.state?.reviewActivityToken, undefined);
});

/**
 * #1138: a /review-now that leaves the exchange in place lets the waiting
 * automatic review go on to review it. The command's queued-input release must
 * not end that review's activity: it stays in progress, so Escape can still
 * cancel it, until it settles and releases queued input itself.
 */
test("a /review-now that an automatic settlement waited for leaves that review's activity in progress", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, false, "pass");
  const live = observeLiveState(t);
  const releases: Array<() => void> = [];
  t.after(() => { for (const release of releases) release(); });
  const holds = { manual: false, automatic: false };
  let captures = 0;
  const realAfter = reviewCheckpoint.captureReviewAfterCheckpoint;
  t.mock.method(reviewCheckpoint, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    const capture = ++captures;
    if (capture > 2) return await realAfter(...args);
    const held = new Promise<void>((resolve) => { releases.push(resolve); });
    if (capture === 1) holds.manual = true; else holds.automatic = true;
    await withinDeadline(`after-checkpoint capture ${capture} was never released`, held, 30000);
    if (capture === 1) {
      return { status: "failed", reason: "raw_checkpoint_failed", detail: "held manual capture failed", evidenceCaptureFailure: true } as const;
    }
    return await realAfter(...args);
  });
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "the run armed an exchange");

  const manual = observeSettlement(Promise.resolve(f.rt.commands.get("review-now")?.("", f.rt.ctx)));
  await withinDeadline("/review-now never reached its after-checkpoint", waitForCondition(() => holds.manual), 20000);
  const automatic = settleWithUsage(f, "run A", 11, 7);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(automatic.done, false, "the automatic settlement waits for the manual review");
  assert.equal(live.state?.reviewInProgress, true, "the waiting automatic review owns the review activity");

  releases[0]!();
  await withinDeadline("/review-now never returned", manual.promise, 30000);
  assert.equal(manual.error, undefined, `/review-now failed: ${String(manual.error)}`);
  assert.equal(window.activeExchange, shared, "the manual review left the exchange in place");
  await withinDeadline("the automatic review never reached its after-checkpoint", waitForCondition(() => holds.automatic), 20000);
  assert.equal(live.state?.reviewInProgress, true, "the manual review's queued-input release did not end the automatic review's activity");
  assert.notEqual(live.state?.reviewActivityToken, undefined, "and the automatic review still owns its activity token");

  releases[1]!();
  await withinDeadline("the automatic settlement never returned", automatic.promise, 30000);
  assert.equal(automatic.error, undefined, `the automatic settlement threw: ${String(automatic.error)}`);
  assert.equal(await f.calls(), "1", "the automatic review's reviewer ran");
  assert.equal(live.state?.reviewInProgress, false, "the automatic review ended its own activity when it settled");
  assert.equal(live.state?.reviewActivityToken, undefined);
});

/**
 * #1138: a pause can find nothing left to settle because the window's owner
 * completed the exchange while it waited. A newer run that started meanwhile
 * still makes the workspace unstable, so the question is refused all the same.
 */
test("a reviewer question is refused when a newer run started although its pause had nothing left to settle", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  const live = observeLiveState(t);
  const hold = holdNextAfterCheckpoint(t);
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");

  // A manual review owns the window and will complete run A's exchange.
  hold.armed = true;
  const manual = observeSettlement(Promise.resolve(f.rt.commands.get("review-now")?.("", f.rt.ctx)));
  await withinDeadline("/review-now never reached its after-checkpoint", waitForCondition(() => hold.held), 20000);
  const question = observeSettlement(Promise.resolve(f.rt.commands.get("ask-reviewer")?.("is the story fine?", f.rt.ctx)));
  await withinDeadline("the question never steered the running turn",
    waitForCondition(() => f.rt.sent.some((entry) => /Pause implementation at this steering boundary/.test(entry.message))), 20000);
  const paused = settleWithUsage(f, "paused for the question", 11, 7);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(paused.done, false, "the pause waits for the manual review");
  await f.start("second request during settlement");
  assert.equal(window.activeExchange, shared, "the newer run shares the live exchange");

  hold.release();
  await withinDeadline("/review-now never returned", manual.promise, 30000);
  await withinDeadline("the pause settlement never returned", paused.promise, 20000);
  await withinDeadline("the question never returned", question.promise, 30000);
  for (const [name, settled] of Object.entries({ manual, paused, question })) {
    assert.equal(settled.error, undefined, `${name} failed: ${String(settled.error)}`);
  }
  assert.ok(window.exchanges.some((exchange) => exchange.sequence === shared.sequence), "the manual review completed the exchange");
  assert.match(f.rt.notices.join("\n"), /newer turn started .*; retry \/ask-reviewer after it settles/,
    `the question is refused with a retry notice: ${JSON.stringify(f.rt.notices.slice(-4))}`);
  assert.equal(await f.calls(), "1", "only the manual review's reviewer ran");
});

/**
 * #1079/#1138: an automatic review that ends without completing its exchange
 * carries its turn's usage to whichever settlement completes it. Two cancelled
 * reviews in a row re-carry the first turn's usage, which must not double it.
 */
test("usage of cancelled automatic reviews is counted once in the later paused commit", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  const live = observeLiveState(t);
  let holdReview = false;
  const realAfter = reviewCheckpoint.captureReviewAfterCheckpoint;
  t.mock.method(reviewCheckpoint, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    if (holdReview) {
      // Cancel from inside the review's own capture, before it can complete.
      holdReview = false;
      cancelled = observeSettlement(Promise.resolve(f.rt.commands.get("review-cancel")?.("", f.rt.ctx)));
    }
    return await realAfter(...args);
  });
  let cancelled: ReturnType<typeof observeSettlement> | undefined;
  await f.initGit(true);
  await f.startSession();
  await f.start("first request");
  await f.edit("a-write", afterTransition);
  const window = live.state?.reviewWindow;
  const shared = window?.activeExchange;
  assert.ok(window && shared, "run A armed an exchange");
  const exchangesBefore = window.exchanges.length;
  for (const [content, input, output] of [["run A", 11, 7], ["run B", 5, 3]] as const) {
    if (content === "run B") await f.start("second request");
    holdReview = true;
    cancelled = undefined;
    const review = settleWithUsage(f, content, input, output);
    await withinDeadline(`${content}'s automatic review never settled`, review.promise, 30000);
    assert.equal(review.error, undefined, `${content}'s settlement threw: ${String(review.error)}`);
    assert.ok(cancelled, `${content}'s automatic review was cancelled while it settled`);
    await withinDeadline("/review-cancel never returned", (cancelled as ReturnType<typeof observeSettlement>).promise, 20000);
    assert.equal(window.activeExchange, shared, `${content}'s cancelled review left the exchange active`);
    assert.equal(window.exchanges.length, exchangesBefore, "and completed nothing");
  }

  await f.rt.commands.get("review-pause")?.("", f.rt.ctx);
  await f.start("third request");
  const third = settleWithUsage(f, "run C", 2, 1);
  await withinDeadline("run C's paused settlement never returned", third.promise, 20000);
  assert.equal(third.error, undefined, `run C's settlement threw: ${String(third.error)}`);
  const completed = window.exchanges.slice(exchangesBefore);
  assert.equal(completed.length, 1, "exactly one exchange was completed");
  assert.equal(completed[0]!.sequence, shared.sequence);
  assert.equal(completed[0]!.actingUsage?.inputTokens, 18, "with each run's acting usage exactly once");
  assert.equal(completed[0]!.actingUsage?.outputTokens, 11);
  await assert.rejects(f.calls(), { code: "ENOENT" }, "no reviewer ran");
});

test("an automatic Git-loss verdict never relabels a newer exchange armed on its window", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  // The exact live-armed before-state is positively lost, so this automatic
  // settlement commits a Git-loss gap and then runs its reviewer.
  await rm(join(f.cwd, ".git"), { recursive: true, force: true });
  await assert.rejects(f.git("rev-parse", "--show-toplevel"), "the Git metadata really is gone");

  const settle = f.settle();
  await waitForFile(f.started);
  // Newer work arms another exchange on the same window while this verdict is
  // still pending. The window object itself stays current, so window identity
  // alone cannot tell this verdict it no longer owns the live exchange.
  // Use a host-started turn: user input would abort the reviewer first.
  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  await writeFile(f.release, "");
  await settle;

  const after = await f.restore();
  const window = after?.reviewWindow;
  assert.ok(window, "the window itself survives");
  assert.equal(window.reviewHistory.length, 0,
    "the stale automatic verdict is never recorded, so the newer exchange is not relabelled as its response");
  const gapExchange = window.exchanges.find((exchange) => exchange.activityCutoff === true);
  assert.ok(gapExchange, "this run's settlement did commit its Git-loss gap");
  const newest = window.activeExchange;
  assert.ok(newest, "the newer exchange is still the live one");
  assert.ok(newest.sequence > gapExchange.sequence, "and it is newer than the exchange this run settled");
  assert.ok(newest.baseline, "the newer exchange keeps the basis it was armed with");
  assert.equal(newest.causedByReviewSequence, undefined, "the newer exchange keeps no borrowed review cause");
  assert.equal(newest.causedByReviewVerdict, undefined);
  assert.equal(newest.reviewResponseMode, undefined);
  const notices = f.rt.notices.join("\n");
  assert.match(notices, /automatic review result was not recorded because its exchange changed/,
    `the run discloses that it stopped: ${notices.slice(-600)}`);
  assert.doesNotMatch(notices, /review gate: passed/, "a stale verdict is never reported as reviewed");
  assert.ok(!f.rt.sent.some((entry) => entry.message.includes("transition-pass passed")),
    "the stale verdict's transmission is never delivered");
  assert.equal(await f.calls(), "1", "the reviewer itself did run to completion");
});

/**
 * #758 (review pass 3): the same automatic boundary also owns correction
 * bookkeeping. A refused automatic verdict must not authorize a capped continuation,
 * spend a correction cycle, or replace the no-progress marker for work it did not
 * review, because a newer exchange armed on the window owes none of it.
 */
test("a refused automatic needs_changes verdict moves no correction budget", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, true, "needs_changes", { gated: true });
  await f.initGit(true);
  await f.startSession();
  // One real correction cycle, so the budget and the no-progress marker are live.
  await writeFile(f.release, "");
  await f.start("first drift");
  await f.edit("story-write", `${original}\nfirst drift\n`);
  await f.settle();
  const before = await f.restore();
  const beforeWindow = before?.reviewWindow;
  assert.ok(beforeWindow, "the window survives the first correction cycle");
  assert.equal(beforeWindow.correctionCycles, 1, "the first needs_changes verdict spent one cycle");
  assert.ok(beforeWindow.lastCorrectionFeedback, "and recorded the no-progress marker");
  const historyBefore = beforeWindow.reviewHistory.length;
  const lastHistorySequence = beforeWindow.reviewHistory.at(-1)?.sequence ?? 0;
  const feedbackBefore = JSON.stringify(beforeWindow.lastCorrectionFeedback);

  // A second automatic verdict is refused: newer work arms another exchange while
  // its reviewer runs, after the settlement already committed its Git-loss gap.
  await f.start("second drift");
  await f.edit("story-write", `${original}\nfirst drift\nsecond drift\n`);
  await rm(join(f.cwd, ".git"), { recursive: true, force: true });
  await assert.rejects(f.git("rev-parse", "--show-toplevel"), "the Git metadata really is gone");
  await rm(f.release);
  await rm(f.started, { force: true });
  const noticesBefore = f.rt.notices.length;
  const sentBefore = f.rt.sent.length;
  const settle = f.settle();
  await waitForFile(f.started);
  // The host can start another exchange without a user interrupt.
  await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
  await writeFile(f.release, "");
  await settle;

  const after = await f.restore();
  const window = after?.reviewWindow;
  assert.ok(window, "the window itself survives");
  assert.equal(window.reviewHistory.length, historyBefore, "the refused verdict records nothing");
  assert.equal(window.correctionCycles, beforeWindow.correctionCycles, "and spends no correction cycle");
  assert.equal(window.lastCappedFollowUp, undefined, "and authorizes no capped continuation");
  assert.equal(JSON.stringify(window.lastCorrectionFeedback), feedbackBefore,
    "and never replaces the no-progress marker for work it did not review");
  const newest = window.activeExchange;
  assert.ok(newest, "the newer exchange is still the live one");
  // Any attribution it carries predates this run: the refused verdict recorded no
  // history entry, so it cannot have been attributed to the newer exchange.
  assert.ok(newest.causedByReviewSequence === undefined
    || newest.causedByReviewSequence <= lastHistorySequence,
    `the newer exchange is attributed only to earlier work: ${newest.causedByReviewSequence} vs ${lastHistorySequence}`);
  // Only what THIS review emitted: the first correction cycle disclosed and
  // delivered for real, and that earlier work is not the subject here.
  const notices = f.rt.notices.slice(noticesBefore).join("\n");
  assert.match(notices, /automatic review result was not recorded because its exchange changed/,
    `the run discloses that it stopped: ${notices.slice(-600)}`);
  assert.doesNotMatch(notices, /review gate: changes requested/, "a stale verdict is never reported as reviewed");
  const sent = f.rt.sent.slice(sentBefore).map((entry) => entry.message).join("\n");
  assert.doesNotMatch(sent, /transition-pass requested changes/,
    "the stale verdict's correction transmission is never delivered");
});

test("an ordinary Tools-only fallback never promotes into an exchange armed during its warning", { timeout: 40000 }, async () => {
  const f = await gitLossFixture("gitloss-fallback-owner", "always");
  try {
    // Adopt the verified raw replacement, so a later review compares snapshots.
    const adopted = await runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
      config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.equal(adopted.result?.verdict, "pass", JSON.stringify(adopted.result?.error));
    const rawBasis = f.window.baseline;
    assert.ok(rawBasis?.kind === "checkpoint" && rawBasis.descriptor.kind === "raw", "the raw replacement was adopted");
    beginAgentRun(f.state);
    const bound = f.window.activeExchange;
    assert.ok(bound);
    bound.baseline = rawBasis;
    await writeFile(join(f.cwd, "later.txt"), "drift after the replacement\n");
    // Damage the adopted record: verification now fails with its typed reason and
    // the ordinary fallback path is the one that warns and promotes.
    const session: { primarySnapshotFallback?: boolean } = {};
    assert.ok(rawBasis.kind === "checkpoint" && rawBasis.descriptor.kind === "raw");
    await appendFile(rawReviewCheckpointRecordPath(f.scope, f.cwd, rawBasis.descriptor), "x");
    let rearmed: ActiveReviewExchange | undefined;
    const reviewerCallsBefore = await readFile(f.marker, "utf8").catch(() => "");
    await assert.rejects(
      runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: rawBasis, window: f.window,
        config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary", session },
        notify: () => {
          if (rearmed) return;
          // Newer work completes the bound exchange and arms a newer one while this
          // run is inside the fallback's mandatory warning.
          completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
          beginAgentRun(f.state);
          rearmed = f.window.activeExchange;
          rearmed!.baseline = rawBasis;
        },
      }),
      /exchange ownership changed before completion/,
      "the fallback refuses an exchange it no longer owns",
    );
    assert.ok(rearmed !== undefined, "the rearm landed while the fallback warning was pending");
    assert.equal(f.window.activeExchange, rearmed, "the newer exchange is never completed by this run");
    assert.equal(rearmed.baseline, rawBasis, "its basis is untouched by the fallback");
    assert.equal(f.window.baseline, rawBasis, "the fallback promoted no basis into the window");
    assert.equal(session.primarySnapshotFallback, undefined, "a refused fallback latches nothing for the session");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), reviewerCallsBefore,
      "the refused run launches no reviewer");
  } finally {
    await cleanupGitLoss(f);
  }
});

test("a snapshot settlement never completes an exchange armed after its comparison began", { timeout: 40000 }, async () => {
  const f = await gitLossFixture("gitloss-snapshot-owner", "always");
  try {
    // The run that adopts the verified raw replacement.
    const adopted = await runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
      config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.equal(adopted.result?.verdict, "pass", JSON.stringify(adopted.result?.error));
    const rawBasis = f.window.baseline;
    assert.ok(rawBasis?.kind === "checkpoint" && rawBasis.descriptor.kind === "raw", "the raw replacement was adopted");
    // A later turn arms a new exchange on the same window, so the next review is a
    // snapshot settlement bound to it.
    beginAgentRun(f.state);
    const bound = f.window.activeExchange;
    assert.ok(bound);
    bound.baseline = rawBasis;
    await writeFile(join(f.cwd, "later.txt"), "drift after the replacement\n");
    const reviewerCallsBefore = await readFile(f.marker, "utf8").catch(() => "");
    const exchangesBefore = f.window.exchanges.length;

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const run = runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: rawBasis, window: f.window,
      config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
      onCheckpointComparison: async () => {
        // Newer work completes the bound exchange and arms a newer one while this
        // run is inside its comparison.
        completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
        beginAgentRun(f.state);
        const newer = f.window.activeExchange;
        assert.ok(newer && newer !== bound, "the newer exchange took the window's live slot");
        newer.baseline = rawBasis;
        release();
        await held;
      },
    });
    await held;
    const newerExchange = f.window.activeExchange;
    assert.ok(newerExchange, "the newer exchange is the live one when the older run returns");
    await assert.rejects(run, /snapshot exchange ownership changed before completion/,
      "the older run refuses to complete an exchange it never bound");
    assert.equal(f.window.activeExchange, newerExchange, "the newer exchange stays live and unconsumed");
    assert.equal(newerExchange.baseline, rawBasis, "and its basis is untouched");
    assert.equal(f.window.exchanges.length, exchangesBefore + 1,
      "only the newer turn's own completion is in history; the older run appended none");
    assert.equal(f.window.baseline, rawBasis, "the window's basis is not moved by the refused run");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), reviewerCallsBefore,
      "the refused run invokes no reviewer");
  } finally {
    await cleanupGitLoss(f);
  }
});

test("a completed Git-loss gap keeps the write that qualified since the last real review", { timeout: 40000 }, async () => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-gitloss-passresponse-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "gitloss-passresponse");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit the story");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const limits = { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes };
    const automatic = (target = window) => runReview({
      cwd, request: "edit the story", before: target.baseline!, window: target, config,
      evidence: target.evidence, checkpointScope: scope, allowGitBaselineReplacement: true,
      requireNewToolActivity: true,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "primary" },
    });

    // The work the first review compares, and a real pass against the Git
    // before-state, then the response that pass armed.
    const story = { toolName: "write", toolInput: { path: "story.txt", content: afterTransition } };
    await recordToolCallEvidence({ state: window.evidence, cwd, ...story, snapshotOptions: limits, exchangeSequence: window.activeExchange!.sequence });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    recordToolResultEvidence({ state: window.evidence, ...story, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: window.activeExchange!.sequence });
    const first = await runReview({
      cwd, request: "edit the story", before: window.baseline!, window, config,
      evidence: window.evidence, checkpointScope: scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.equal(first.result?.verdict, "pass", JSON.stringify(first.result?.error));
    recordReviewerFeedbackAndArmExchange(state, {
      result: first.result!, reviewerResults: first.reviewerResults, reviewSequence: first.reviewSequence,
      source: "manual", disposition: "sent_for_observation", reviewedBaseline: first.reviewedBaseline!,
      snapshotCompared: true, displayLabels: first.reviewerDisplayLabels ?? {},
    });
    const response = window.activeExchange!;
    assert.equal(response.reviewResponseMode, "observation", "the window is answering a pass");
    assert.equal(response.causedByReviewVerdict, "pass");

    // A qualifying mutation inside that pass-response interval, and the Git
    // metadata is lost while the response is still open.
    const write = { toolName: "write", toolInput: { path: "extra.txt", content: "written during the pass response\n" } };
    const toolCallId = "gap-in-root-write";
    const toolResult = { content: [{ type: "text", text: "written" }] };
    await capturePrimaryOperationBoundary({ state: window.evidence, cwd, ...write, toolCallId, config,
      callSequence: window.evidence.nextSequence });
    await recordToolCallEvidence({ state: window.evidence, cwd, ...write, snapshotOptions: limits, exchangeSequence: response.sequence });
    await writeFile(join(cwd, "extra.txt"), "written during the pass response\n");
    await settlePrimaryOperationBoundary({ state: window.evidence, cwd, toolName: write.toolName, toolCallId,
      exchangeSequence: response.sequence, config });
    recordToolResultEvidence({ state: window.evidence, ...write, result: toolResult, exchangeSequence: response.sequence });
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    await assert.rejects(gitIn(cwd, "rev-parse", "--show-toplevel"), "the Git metadata really is gone");

    // The settlement of that response loses the before-state with the fallback Off:
    // no reviewer runs, and the completed gap keeps the pass-response metadata and
    // the tool events of the interval it never assessed.
    // The reviewer's own marker is cleared for each later stage: only a reviewer
    // that runs from here on would rewrite it.
    await rm(marker, { force: true });
    const gap = await automatic();
    assert.equal(gap.evidenceFailure?.reason, "git_metadata_lost", JSON.stringify(gap.evidenceFailure));
    assert.ok(gap.noReviewReason === "snapshot_evidence_unavailable" || gap.noReviewReason === "git_loss_gap_without_review",
      `the fallback-Off Git-loss stop: ${gap.noReviewReason}`);
    assert.equal(gap.result, undefined, "no reviewer ran for the gap");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "the gap wrote no reviewer output");
    const gapExchange = window.exchanges.at(-1)!;
    assert.equal(gapExchange.causedByReviewVerdict, "pass", "the completed gap keeps the pass-response metadata");
    assert.equal(gapExchange.reviewResponseMode, "observation");
    assert.ok(gapExchange.evidenceEvents.length > 0, "and the tool events of the interval it never assessed");
    assert.equal(gapExchange.activityCutoff, true, "snapshot coverage is forward only");
    assert.equal(gapExchange.capturedGapPassActivity, true, "the in-root operation established affirmative capture");
    const rawBasis = window.baseline;
    assert.ok(rawBasis?.kind === "checkpoint" && rawBasis.descriptor.kind === "raw");
    assert.equal(window.activeExchange, undefined);
    const unchanged = await automatic();
    assert.equal(unchanged.result, undefined, "historical activity alone does not run an unchanged review");
    assert.equal(window.baseline, rawBasis, "unchanged settlement keeps the forward-only basis");
    assert.equal(await readFile(marker, "utf8").catch(() => ""), "", "no reviewer ran in the unchanged interval");

    const sessionFile = join(root, "session.jsonl");
    await writeFile(sessionFile, "");
    const store = new SessionStateStore({ sessionId: scope.sessionId, sessionFile, cwd });
    await store.save(state, { waveRoots: [], bundles: [] }, config);
    const restored = (await store.restore(cwd, scope))?.state;
    const resumed = restored?.reviewWindow;
    assert.ok(restored && resumed?.baseline?.kind === "checkpoint" && resumed.baseline.descriptor.kind === "raw");
    assert.notEqual(resumed.evidence, window.evidence, "the runtime-only operation proof cannot survive by object identity");
    assert.equal(resumed.exchanges.find((exchange) => exchange.sequence === gapExchange.sequence)?.capturedGapPassActivity, true);

    // A plain edit after the replacement, with no new write call. The write the
    // interval recorded since the last real review still satisfies the ordinary
    // activity prerequisite — installing a raw before-state spends nothing — while
    // the snapshot patch measures only the work the replacement can attribute.
    await writeFile(join(cwd, "story.txt"), `${afterTransition} drifted after the replacement\n`);
    // The restored window answers the same pass in a new observation exchange.
    beginAgentRun(restored);
    setReviewWindowCheckpointBaseline(restored, resumed.baseline);
    assert.equal(resumed.activeExchange?.reviewResponseMode, "observation");
    assert.notEqual(resumed.activeExchange?.sequence, gapExchange.sequence);
    await rm(marker, { force: true });
    const later = await automatic(resumed);
    assert.equal(later.result?.verdict, "pass",
      `the same pass's earlier captured write still qualifies the re-armed response: ${JSON.stringify(later.noReviewReason ?? later.result?.error)}`);
    const patched = later.changes.filter((change) => !change.path.startsWith("/")).map((change) => change.path);
    assert.deepEqual(patched, ["story.txt"],
      "the snapshot patch covers the edit after the replacement and none of the pre-gap workspace work");
    assert.notEqual(await readFile(marker, "utf8").catch(() => ""), "",
      "the reviewer ran for the post-replacement edit");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

/**
 * #758: the same rule in the other direction, with a real raw before-state. The
 * only qualifying write is recorded before the workspace becomes a Git repository,
 * so the checkpoint kind the next capture would choose changes after that write.
 * The format change spends nothing: the write since the last real review still
 * triggers the review, and the patch is measured against the raw before-state the
 * window still carries.
 */
test("a raw before-state still reviews a write recorded before the workspace became a Git repository", { timeout: 40000 }, async () => {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const root = await mkdtemp(join(tmpdir(), "prg-rawtogit-"));
  process.env.GIT_CEILING_DIRECTORIES = root;
  const scope = testCheckpointScope(disposableAgentDir(), "rawtogit");
  const marker = join(root, "reviewer-ran");
  const config = reviewerConfig(marker);
  try {
    await mkdir(join(root, "workspace"));
    const cwd = await realpath(join(root, "workspace"));
    await writeFile(join(cwd, "story.txt"), original);
    const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    assert.equal(captured.value.kind, "raw", "with no Git metadata the before-state is a raw snapshot");
    const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
    const state = createState();
    rememberUserRequest(state, "edit the story");
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, baseline);
    const window = state.reviewWindow!;
    const limits = { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes };
    const automatic = () => runReview({
      cwd, request: "edit the story", before: window.baseline!, window, config,
      evidence: window.evidence, checkpointScope: scope, allowGitBaselineReplacement: true,
      requireNewToolActivity: true,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "primary" },
    });

    // The last real review, against the raw before-state, plus the response it armed.
    const firstWrite = { toolName: "write", toolInput: { path: "story.txt", content: afterTransition } };
    await recordToolCallEvidence({ state: window.evidence, cwd, ...firstWrite, snapshotOptions: limits, exchangeSequence: window.activeExchange!.sequence });
    await writeFile(join(cwd, "story.txt"), afterTransition);
    recordToolResultEvidence({ state: window.evidence, ...firstWrite, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: window.activeExchange!.sequence });
    const first = await runReview({
      cwd, request: "edit the story", before: window.baseline!, window, config,
      evidence: window.evidence, checkpointScope: scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.equal(first.result?.verdict, "pass", JSON.stringify(first.result?.error));
    recordReviewerFeedbackAndArmExchange(state, {
      result: first.result!, reviewerResults: first.reviewerResults, reviewSequence: first.reviewSequence,
      source: "manual", disposition: "sent_for_observation", reviewedBaseline: first.reviewedBaseline!,
      snapshotCompared: true, displayLabels: first.reviewerDisplayLabels ?? {},
    });
    const response = window.activeExchange!;
    assert.equal(response.reviewResponseMode, "observation", "the window is answering a pass");

    // The only qualifying write since that review — while the workspace is still
    // not a repository.
    const write = { toolName: "write", toolInput: { path: "extra.txt", content: "written before git init\n" } };
    const toolCallId = "rawtogit-write-1";
    await recordToolCallEvidence({ state: window.evidence, cwd, ...write, snapshotOptions: limits, exchangeSequence: response.sequence });
    await capturePrimaryOperationBoundary({ state: window.evidence, cwd, ...write, toolCallId, config,
      callSequence: window.evidence.events.at(-1)!.sequence });
    await writeFile(join(cwd, "extra.txt"), "written before git init\n");
    await settlePrimaryOperationBoundary({ state: window.evidence, cwd, toolName: write.toolName, toolCallId,
      exchangeSequence: response.sequence, config });
    recordToolResultEvidence({ state: window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: response.sequence });

    // The format change: from here a new capture would choose a Git checkpoint,
    // while the window still carries the raw before-state.
    await gitIn(cwd, "init", "-q");
    await gitIn(cwd, "add", ".");
    await gitIn(cwd, "commit", "-qm", "seed");
    assert.equal(window.baseline?.kind === "checkpoint" && window.baseline.descriptor.kind, "raw",
      "the window still carries the raw before-state");
    await rm(marker, { force: true });

    const later = await automatic();
    assert.equal(later.result?.verdict, "pass",
      `the write recorded before the format change still satisfies the ordinary activity prerequisite: ${JSON.stringify(later.noReviewReason ?? later.result?.error)}`);
    assert.equal(later.evidenceMethod, "snapshot", "the settlement compared workspace evidence");
    assert.ok(later.changes.some((change) => change.path === "extra.txt"),
      `the patch is measured against the raw before-state and covers the write recorded before the format change: ${JSON.stringify(later.changes.map((change) => change.path))}`);
    assert.notEqual(await readFile(marker, "utf8").catch(() => ""), "", "the reviewer ran for it");
  } finally {
    await rm(root, { recursive: true, force: true });
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  }
});

test("a Git-loss Tools-only fallback that no longer owns its exchange never latches the session", { timeout: 20000 }, async () => {
  const f = await gitLossFixture("gitloss-latch-refused");
  const session: { primarySnapshotFallback?: boolean } = {};
  let scheduled = false;
  let rearmed: ActiveReviewExchange | undefined;
  try {
    await assert.rejects(
      runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary", session },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
          beginAgentRun(f.state);
          rearmed = f.window.activeExchange;
          rearmed!.baseline = f.baseline;
        },
      }),
      /not a git repository/,
      "the fallback refuses an exchange it no longer owns",
    );
    assert.ok(rearmed !== undefined, "the rearm landed during the settlement's warning");
    assert.equal(f.window.activeExchange, rearmed, "the newer exchange is never completed as the gap");
    assert.equal(session.primarySnapshotFallback, undefined, "a refused fallback latches nothing");
    assert.equal(f.window.baseline, f.baseline, "the window's basis is untouched");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
    // #758: fallback eligibility is not commitment. The refused run may not leave
    // a claim on the live evidence that it moved the window's basis.
    const notes = f.window.evidence.reviewEvidenceNotes ?? [];
    assert.ok(!notes.some((note) => /committed the ordinary Tools-only fallback baseline/.test(note)),
      `a refused fallback never claims a commitment it did not make: ${JSON.stringify(notes)}`);
  } finally {
    await cleanupGitLoss(f);
  }
});

/**
 * An unconfirmed cleanup of the replacement capture is an independent failure,
 * never "no replacement could be captured". Whether the unsettled resource is
 * the record writer (whose generation is retained) or a workspace read handle,
 * settlement stops on the fail-closed error path: neither fallback disposition
 * may commit a verdict, consume the exchange, move the basis, or latch Tools
 * only for the session.
 */
for (const [snapshotFailureFallback, failedPath] of [
  [false, "record.tmp"], [true, "record.tmp"],
  [false, "story.txt"], [true, "story.txt"],
] as const) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a Git-loss replacement capture with unconfirmed ${failedPath} cleanup fails closed (fallback ${fallback})`, { timeout: 20000 }, async (t) => {
    // The label becomes this session's directory name in the checkpoint chain, so
    // it never embeds the mocked path: a component ending in `record.tmp` would
    // itself be an `open` the injection below claims, and the run would report an
    // unrelated chain-sync handle instead of the writer under test.
    const kind = failedPath === "record.tmp" ? "writer" : "workspace";
    const f = await gitLossFixture(`gitloss-cleanup-unconfirmed-${fallback}-${kind}`, "always");
    const session: { primarySnapshotFallback?: boolean } = {};
    const open = fsp.open;
    t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const matches = failedPath === "record.tmp"
        ? String(args[0]).endsWith("record.tmp")
        : String(args[0]) === join(f.cwd, failedPath);
      if (!matches) return handle;
      const close = handle.close.bind(handle);
      // The descriptor really closes (no fd leak); only its closure is reported
      // as failed, so that resource's settlement genuinely is not confirmed.
      return Object.assign(handle, {
        close: async () => {
          await close();
          throw Object.assign(new Error(`injected ${failedPath} close failure`), { code: "EIO" });
        },
      });
    });
    try {
      const refused = await runReview({
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: f.config, evidence: f.window.evidence, allowGitBaselineReplacement: true, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary", session },
      }).then(() => undefined, (caught: unknown) => caught);
      assert.match(String(refused), /could not confirm its own cleanup/,
        "the cleanup failure keeps its own diagnostic instead of selecting a fallback disposition");
      assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is never replaced after an unconfirmed cleanup");
      assert.equal(f.window.activeExchange, f.exchange, "no exchange is consumed");
      assert.deepEqual(f.window.exchanges, [], "no gap exchange is recorded");
      assert.equal(f.window.forwardOnlyGap, undefined, "no forward-only boundary is established");
      assert.equal(session.primarySnapshotFallback, undefined, "the session is never latched Tools only");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
      assert.deepEqual(f.window.evidence.reviewEvidenceNotes ?? [], [], "no coverage claim is recorded");
      const store = reviewCheckpointSessionDirectory(f.scope);
      assert.deepEqual(await filesNamed(store, "record.json"), [], "no replacement record is published");
      assert.equal((await filesNamed(store, "record.tmp")).length,
        failedPath === "record.tmp" ? 1 : 0,
        `only the unconfirmed record writer leaves a temporary record (${String(refused)})`);
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

/**
 * Arm a window on a real Git checkpoint in a workspace whose ANCESTOR is a
 * symlink: the process reaches the workspace lexically, a tool names its files
 * by their canonical absolute paths, and the checkpoint verifies the canonical
 * spelling of that same directory.
 */
async function symlinkedGitLossFixture(label: string) {
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const base = await realpath(await mkdtemp(join(tmpdir(), `prg-${label}-`)));
  process.env.GIT_CEILING_DIRECTORIES = base;
  const scope = testCheckpointScope(disposableAgentDir(), label);
  const marker = join(base, "reviewer-ran");
  const config = reviewerConfig(marker, "always");
  await mkdir(join(base, "workspace"));
  // The workspace itself is a real directory; only its parent is a link.
  await plantDirectoryLink(base, join(base, "alias"));
  const cwd = join(base, "alias", "workspace");
  const realWorkspace = join(base, "workspace");
  await writeFile(join(cwd, "story.txt"), original);
  await gitIn(cwd, "init", "-q");
  await gitIn(cwd, "add", ".");
  await gitIn(cwd, "commit", "-qm", "seed");
  const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
  if (captured.status !== "ok") throw new Error(`git arm failed: ${JSON.stringify(captured)}`);
  const baseline = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
  const state = createState();
  rememberUserRequest(state, "edit after the Git metadata is removed");
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, baseline);
  const window = state.reviewWindow!;
  const exchange = window.activeExchange!;
  exchange.baseline = baseline;
  return { priorCeiling, base, scope, marker, config, cwd, realWorkspace, state, window, exchange, baseline };
}

test("a Git-loss candidate named by its canonical path stays in-workspace through a symlinked ancestor", { timeout: 30000 }, async () => {
  const f = await symlinkedGitLossFixture("gitloss-alias");
  try {
    const limits = { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes };
    const realExtra = join(f.realWorkspace, "extra.txt");
    // Both qualifying writes address the workspace by its CANONICAL spelling.
    const extra = { toolName: "write", toolInput: { path: realExtra, content: gapOnly } };
    await recordToolCallEvidence({ state: f.window.evidence, cwd: f.cwd, ...extra, snapshotOptions: limits, exchangeSequence: f.exchange.sequence });
    await writeFile(realExtra, gapOnly);
    recordToolResultEvidence({ state: f.window.evidence, ...extra, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: f.exchange.sequence });
    const story = { toolName: "write", toolInput: { path: join(f.realWorkspace, "story.txt"), content: afterTransition } };
    await recordToolCallEvidence({ state: f.window.evidence, cwd: f.cwd, ...story, snapshotOptions: limits, exchangeSequence: f.exchange.sequence });
    await writeFile(join(f.realWorkspace, "story.txt"), afterTransition);
    recordToolResultEvidence({ state: f.window.evidence, ...story, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: f.exchange.sequence });
    await rm(join(f.cwd, ".git"), { recursive: true, force: true });
    await assert.rejects(gitIn(f.cwd, "rev-parse", "--show-toplevel"), "the Git metadata really is gone");

    const input = {
      allowGitBaselineReplacement: true,
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline,
      window: f.window, config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" as const },
    };
    const gap = await runReview(input);
    assert.equal(gap.result?.error, undefined, JSON.stringify(gap.result?.error ?? gap.noReviewReason));
    assert.ok(f.window.baseline?.kind === "checkpoint" && f.window.baseline.descriptor.kind === "raw",
      "the gap adopted its replacement file-snapshot basis");
    const owned = [...f.window.evidence.candidates.entries()].find(([key]) => key === realExtra);
    assert.ok(owned, `the canonically named candidate is owned: ${[...f.window.evidence.candidates.keys()].join(", ")}`);
    assert.equal(owned?.[1].baseline?.exists, true,
      "the replacement's refresh moved this candidate's boundary with the workspace baseline instead of treating it as external");

    // A later settlement against the replacement basis: the gap-only file was
    // never touched again, so it is neither a change nor a new side effect.
    rememberUserRequest(f.state, "edit the story again");
    beginAgentRun(f.state);
    const laterExchange = f.window.activeExchange!;
    const laterWrite = { toolName: "write", toolInput: { path: join(f.realWorkspace, "story.txt"), content: subsequent } };
    await recordToolCallEvidence({ state: f.window.evidence, cwd: f.cwd, ...laterWrite, snapshotOptions: limits, exchangeSequence: laterExchange.sequence });
    await writeFile(join(f.realWorkspace, "story.txt"), subsequent);
    recordToolResultEvidence({ state: f.window.evidence, ...laterWrite, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: laterExchange.sequence });
    const later = await runReview({ ...input, before: f.window.baseline!, request: "edit the story again" });
    assert.equal(later.result?.error, undefined, JSON.stringify(later.result?.error ?? later.noReviewReason));
    const paths = later.changes.map((change) => change.path);
    assert.ok(paths.includes("story.txt"), `the new qualifying write is disclosed: ${paths.join(", ")}`);
    assert.ok(!paths.some((path) => path.includes("extra.txt")),
      `the gap-only file never resurfaces as a new change: ${paths.join(", ")}`);
    const sideEffects = await readFile(join(later.invocationDir!, "side-effect.patch.diff"), "utf8");
    assert.doesNotMatch(sideEffects, /extra\.txt/, "the side-effect patch never carries the gap-only file");
  } finally {
    await rm(f.base, { recursive: true, force: true });
    if (f.priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = f.priorCeiling;
  }
});

test("a non-adopting fallback-On Git-loss settlement never completes an exchange armed during its warning", { timeout: 20000 }, async () => {
  const f = await gitLossFixture("gitloss-nonadopting-rearm");
  try {
    let scheduled = false;
    let rearmed: ActiveReviewExchange | undefined;
    await assert.rejects(
      runReview({
        // No `allowGitBaselineReplacement`: this caller adopts no replacement,
        // which is the shape the native lane has.
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          const rearm = (): void => {
            completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
            beginAgentRun(f.state);
            rearmed = f.window.activeExchange;
            rearmed!.baseline = f.baseline;
          };
          let hops = 4;
          const step = (): void => { if (--hops <= 0) { rearm(); return; } queueMicrotask(step); };
          queueMicrotask(step);
        },
      }),
      /not a git repository/,
      "the loss belongs to the exchange this run bound, so a newer exchange is refused",
    );
    assert.ok(rearmed !== undefined, "the rearm landed while the warning was pending");
    assert.equal(f.window.activeExchange, rearmed, "the newer exchange is never consumed as this gap");
    assert.equal(f.window.exchanges.length, 1, "only the rearm's own completion is recorded");
    assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is never replaced");
    assert.deepEqual(await rawRecords(f.scope), [], "a non-adopting run captures no replacement record");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "the refused run launches no reviewer");
    // #758: the re-arm refusal lands after the fallback became eligible. Only the
    // guarded promotion writes the commitment claim, so a refused run leaves none.
    const notes = f.window.evidence.reviewEvidenceNotes ?? [];
    assert.ok(!notes.some((note) => /committed the ordinary Tools-only fallback baseline/.test(note)),
      `a refused non-adopting fallback never claims a committed basis: ${JSON.stringify(notes)}`);
  } finally {
    await cleanupGitLoss(f);
  }
});

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`tracked background work that starts during the Git-loss warning defers settlement (fallback ${fallback})`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-writer-${fallback}`);
    try {
      let ready = true;
      let flipped = false;
      const output = await runReview({
        allowGitBaselineReplacement: true,
        cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
        config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
        allowGitBaselineAdoption: () => ready,
        notify: () => {
          if (flipped) return;
          flipped = true;
          // A ShellStart process group or delegated subtask starts while the
          // warning is pending, after the pre-capture readiness sample passed.
          ready = false;
        },
      });
      assert.ok(flipped, "the writer started while the settlement was inside its warning");
      assert.equal(output.noReviewReason, "git_loss_adoption_deferred",
        `a lost writer gate defers instead of settling: ${JSON.stringify(output.result?.error ?? output.noReviewReason)}`);
      assert.equal(output.result, undefined, "the deferred settlement runs no reviewer");
      assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is kept for the retry");
      assert.equal(f.window.activeExchange, f.exchange, "the live exchange is kept for the retry");
      assert.deepEqual(f.window.exchanges, [], "no gap exchange is recorded");
      assert.equal(f.window.forwardOnlyGap, undefined, "no forward-only boundary is established");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement capture is released, not orphaned");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer launches");
      const notes = f.window.evidence.reviewEvidenceNotes ?? [];
      assert.ok(notes.some((note) => /deferred/i.test(note)), `the deferral is disclosed: ${notes.join(" | ")}`);
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`a review window cleared during the Git-loss warning commits nothing (fallback ${fallback})`, { timeout: 20000 }, async () => {
    const f = await gitLossFixture(`gitloss-cleared-${fallback}`);
    try {
      let cleared = false;
      await assert.rejects(
        runReview({
          allowGitBaselineReplacement: true,
          cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
          config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "primary" },
          ownsReviewWindow: () => f.state.reviewWindow === f.window,
          notify: () => {
            if (cleared) return;
            cleared = true;
            // `/review-clear` does not wait for a command-driven run: it detaches
            // this window while the settlement is inside its warning, and a fresh
            // prompt arms a different one.
            f.state.reviewWindow = undefined;
            beginAgentRun(f.state);
          },
        }),
        /not a git repository/,
        "a detached window never receives the replacement basis",
      );
      assert.ok(cleared, "the clear landed while the settlement was inside its warning");
      assert.equal(f.window.baseline, f.baseline, "the detached window keeps its proved-lost basis");
      assert.equal(f.window.activeExchange, f.exchange, "the detached window's exchange is untouched");
      assert.deepEqual(f.window.exchanges, [], "no gap exchange is recorded on the detached window");
      assert.equal(f.window.reviewHistory.length, 0, "the detached window records no verdict");
      assert.notEqual(f.state.reviewWindow, f.window, "the session reviews a different window");
      assert.equal(f.state.reviewWindow?.reviewHistory.length ?? 0, 0, "the current window receives no stale verdict");
      assert.ok(f.state.reviewWindow?.baseline === undefined || f.state.reviewWindow.baseline !== f.baseline,
        "the new window keeps its own comparison basis");
      assert.deepEqual(await rawRecords(f.scope), [], "the staged replacement record is released");
      assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer launches for a detached window");
    } finally {
      await cleanupGitLoss(f);
    }
  });
}

test("/review-now never records its verdict into a window that was cleared while its reviewer ran", { timeout: 40000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);

  const review = f.rt.commands.get("review-now")?.("", f.rt.pi);
  assert.ok(review, "the manual review command exists");
  await waitForFile(f.started);
  // `/review-clear` refuses only while `reviewInProgress` is set, which the
  // command-driven run never claims: it detaches this window mid-review.
  await f.rt.commands.get("review-clear")?.("", f.rt.pi);
  assert.equal((await f.restore())?.reviewWindow, undefined, "the clear detached the window mid-review");
  await writeFile(f.release, "");
  await review;

  const after = await f.restore();
  assert.equal(after?.reviewWindow, undefined,
    "the cleared window's verdict is never recorded into a new window");
  assert.equal(after?.lastQuestionWindow, undefined, "no stale question window is armed either");
  const notices = f.rt.notices.join("\n");
  assert.match(notices, /cleared or replaced; its result was not recorded/,
    `the run discloses that it stopped: ${notices.slice(-400)}`);
  assert.doesNotMatch(notices, /review gate: passed/, "a detached review is never reported as reviewed");
  assert.equal(await f.calls(), "1", "the reviewer itself did run to completion");
});

/**
 * #758 (review pass 1): a manual verdict is bound to the exchange generation its
 * settlement produced, not to the window object. A Git-loss `/review-now` commits
 * its gap, then awaits a gated reviewer; a newer turn arms another exchange on the
 * SAME window in that interval. The stale verdict must never be recorded through
 * `recordReviewerFeedbackAndArmExchange`, because that would relabel the newer
 * exchange as a response to feedback that never reviewed it.
 */
test("/review-now never records its verdict into an exchange armed on its window after its gap committed", { timeout: 40000 }, async (t) => {
  const f = await fixture(t, true, "pass", { gated: true });
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  // The exact live-armed before-state is positively lost, so this manual settlement
  // commits a Git-loss gap and then runs its reviewer.
  await rm(join(f.cwd, ".git"), { recursive: true, force: true });
  await assert.rejects(f.git("rev-parse", "--show-toplevel"), "the Git metadata really is gone");
  // No state restore here: while the loss is unsettled, loading the persisted Git
  // baseline is itself a fail-closed refusal. The exchange generation this run
  // started from is read from the final persisted state below.
  const sentBefore = f.rt.sent.length;

  const review = f.rt.commands.get("review-now")?.("", f.rt.pi);
  assert.ok(review, "the manual review command exists");
  await waitForFile(f.started);
  // Newer work arms another exchange on the same window while this verdict is still
  // pending. The window object itself stays current, so window identity alone cannot
  // tell this verdict it is no longer the exchange it settled.
  await f.start("a newer turn arms a newer exchange");
  await writeFile(f.release, "");
  await review;

  const after = await f.restore();
  const window = after?.reviewWindow;
  assert.ok(window, "the window itself survives");
  assert.equal(window.reviewHistory.length, 0,
    "the stale verdict is never recorded, so the newer exchange is not relabelled as its response");
  const gapExchange = window.exchanges.find((exchange) => exchange.activityCutoff === true);
  assert.ok(gapExchange, "this run's settlement did commit its Git-loss gap");
  const newest = window.activeExchange;
  assert.ok(newest, "the newer exchange is still the live one");
  assert.ok(newest.sequence > gapExchange.sequence,
    "and it is newer than the exchange this run settled");
  assert.equal(newest.causedByReviewSequence, undefined, "the newer exchange keeps no borrowed review cause");
  assert.equal(newest.causedByReviewVerdict, undefined);
  assert.equal(newest.reviewResponseMode, undefined);
  assert.equal(f.rt.sent.length, sentBefore, "the stale verdict's transmission is never delivered");
  const notices = f.rt.notices.join("\n");
  assert.match(notices, /armed or completed by newer work; its result was not recorded/,
    `the run discloses that it stopped: ${notices.slice(-500)}`);
  assert.doesNotMatch(notices, /review gate: passed/, "a stale verdict is never reported as reviewed");
  assert.equal(await f.calls(), "1", "the reviewer itself did run to completion");
});

test("a paused fallback-On Git-loss settlement never completes an exchange re-armed after settlement returns", { timeout: 20000 }, async () => {
  const f = await gitLossFixture("gitloss-paused-rearm");
  try {
    let scheduled = false;
    let rearmed: ActiveReviewExchange | undefined;
    await assert.rejects(
      collectPausedReviewExchange({
        cwd: f.cwd, config: f.config, evidence: f.window.evidence, window: f.window,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
        notify: () => {
          if (scheduled) return;
          scheduled = true;
          const rearm = (): void => {
            completeActiveExchange(f.window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
            beginAgentRun(f.state);
            rearmed = f.window.activeExchange;
            rearmed!.baseline = f.baseline;
          };
          // Land after the settlement's own bound-exchange check passed, while the
          // paused collector is between settling and completing the window's
          // active exchange: this is the window only the collector can guard.
          let hops = 4;
          const step = (): void => { if (--hops <= 0) { rearm(); return; } queueMicrotask(step); };
          queueMicrotask(step);
        },
      }),
      /not a git repository/,
      "the paused collector refuses to complete an exchange it no longer owns",
    );
    assert.ok(rearmed !== undefined, "the rearm landed after the settlement returned");
    assert.equal(f.window.activeExchange, rearmed, "the newer exchange stays active");
    assert.equal(f.window.exchanges.length, 1, "the paused collector appended no completion of the older exchange");
    assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is never replaced");
  } finally {
    await cleanupGitLoss(f);
  }
});

test("a non-adopting fallback-On Git-loss settlement cancelled during artifact sync appends no completion", { timeout: 20000 }, async (t) => {
  const f = await gitLossFixture("gitloss-nonadopting-cancel");
  try {
    // A window bundle makes the no-invocation artifact synchronization real, and
    // the cancellation lands inside that await.
    f.window.bundleDir = join(f.root, "bundle");
    // An outstanding review requirement keeps the run past the no-initial-changes
    // gate and into the #461 fresh-activity gate, whose artifact synchronization
    // is the await this cancellation lands inside.
    f.window.evidence.requiresReview = true;
    const controller = new AbortController();
    let syncs = 0;
    // The synchronization is the await this cancellation lands inside; the test
    // replaces it rather than building a full bundle for it to rewrite.
    t.mock.method(bundle, "syncReviewWindowArtifacts", async () => {
      syncs += 1;
      controller.abort();
    });
    const output = await runReview({
      cwd: f.cwd, request: "edit after the Git metadata is removed", before: f.baseline, window: f.window,
      config: f.config, evidence: f.window.evidence, checkpointScope: f.scope,
      requireNewToolActivity: true,
      signal: controller.signal,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    });
    assert.ok(syncs > 0, "the no-invocation artifact synchronization ran");
    assert.equal(output.result?.error, "aborted", `a staged gap follows the aborted lifecycle: ${JSON.stringify(output.result?.error ?? output.noReviewReason)}`);
    assert.equal(f.window.exchanges.length, 0, "the staged gap exchange is never appended after cancellation");
    assert.equal(f.window.activeExchange, f.exchange, "the live exchange is untouched");
    assert.equal(f.window.baseline, f.baseline, "the proved-lost basis is kept");
    assert.equal(await readFile(f.marker, "utf8").catch(() => ""), "", "no reviewer runs");
    // #758: the cancellation lands after the fallback became eligible, so the
    // commitment note would already be on the live evidence if shared settlement
    // wrote it before the guarded promotion that performs the commitment.
    const notes = f.window.evidence.reviewEvidenceNotes ?? [];
    assert.ok(!notes.some((note) => /committed the ordinary Tools-only fallback baseline/.test(note)),
      `a cancelled settlement leaves no claim of a committed basis: ${JSON.stringify(notes)}`);
  } finally {
    await cleanupGitLoss(f);
  }
});

test("automatic settlement defers a Git-loss gap when a tracked writer starts during the warning", { timeout: 40000 }, async (t) => {
  const f = await fixture(t, true);
  let writerStarted = false;
  const realReadiness = ExecutionToolManager.prototype.reviewReadiness;
  t.mock.method(ExecutionToolManager.prototype, "reviewReadiness", function (this: ExecutionToolManager) {
    if (!writerStarted) return realReadiness.call(this);
    return [{ executionId: "exec-writer", kind: "execute", taskId: "task-writer", title: "writer", state: "running" }];
  });
  // Readiness passed when the turn was admitted and when the settlement first
  // sampled it. The writer starts while the replacement capture is in flight,
  // which is after both samples and before the settlement can commit.
  const realCaptureAfterLoss = reviewCheckpoint.captureRawReviewCheckpointAfterGitLoss;
  let captures = 0;
  t.mock.method(reviewCheckpoint, "captureRawReviewCheckpointAfterGitLoss", async (...args: Parameters<typeof realCaptureAfterLoss>) => {
    captures += 1;
    writerStarted = true;
    return await realCaptureAfterLoss(...args);
  });
  const savedGit = join(f.cwd, "..", "saved-git-metadata");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit story when the Git metadata is removed");
  // Moved aside, never deleted: a deferred settlement leaves the retained Git
  // before-state reviewable, which is what the restore below proves.
  await rename(join(f.cwd, ".git"), savedGit);
  await f.edit("gap-write", afterTransition);
  await f.settle();

  const notices = f.rt.notices.join("\n");
  assert.ok(captures > 0 && writerStarted, "the writer started while the automatic settlement was still settling");
  assert.match(notices, /deferred while tracked background work/, `the deferral is disclosed: ${notices.slice(-500)}`);
  assert.doesNotMatch(notices, /reviewer failed|review gate: passed/, "no reviewer outcome is claimed");
  await rename(savedGit, join(f.cwd, ".git"));
  const after = await f.restore();
  assert.ok(after?.reviewWindow, "the window stays open for a later retry");
  assert.ok(after?.reviewWindow?.baseline?.kind === "checkpoint"
    && after.reviewWindow.baseline.descriptor.kind === "git", "the proved-lost Git basis is retained");
  assert.equal(after?.reviewWindow?.reviewHistory.length ?? 0, 0, "no verdict was recorded");
  const notes = after?.reviewWindow?.evidence.reviewEvidenceNotes ?? [];
  assert.ok(notes.some((note) => /deferred/i.test(note)), `the deferral is durable: ${notes.join(" | ")}`);
  assert.doesNotMatch(notes.join("\n"), /cannot be compared|until a new baseline is established/,
    "a retained basis is never recorded as permanently uncovered");
});

test("/review-now never closes a window the session stopped reviewing during its no-change notice", { timeout: 40000 }, async (t) => {
  const f = await fixture(t, true, "pass");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);
  await f.rt.commands.get("review-now")?.("", f.rt.pi);
  assert.equal((await f.restore())?.reviewWindow?.reviewHistory.at(-1)?.verdict, "pass",
    "the first manual pass keeps the window open with its observation response");

  // `/review-clear` detaches the window INSIDE the no-change notice's await, so
  // the close that follows would act on a window the session no longer reviews.
  // The command's notices go through the context this test invoked it with.
  const pi = f.rt.pi;
  const realNotify = pi.notify.bind(pi);
  let cleared = false;
  pi.notify = (message: string): void => {
    if (!cleared && /no changes detected/.test(message)) {
      cleared = true;
      void f.rt.commands.get("review-clear")?.("", f.rt.pi);
    }
    realNotify(message);
  };
  await f.rt.commands.get("review-now")?.("", f.rt.pi);

  assert.ok(cleared, "the clear landed while the no-change notice was pending");
  assert.match(f.rt.notices.join("\n"), /cleared or replaced; its result was not recorded/,
    "the run stops and discloses instead of closing a window it no longer owns");
  assert.equal((await f.restore())?.reviewWindow, undefined, "no window is re-armed or closed by the stale run");
});

test("/review-now cancels a durable review transmission whose window is cleared during the dispatch persistence", { timeout: 40000 }, async (t) => {
  const f = await fixture(t, true, "needs_changes");
  await f.initGit(true);
  await f.startSession();
  await f.start("edit the story");
  await f.edit("story-write", afterTransition);

  const sentBefore = f.rt.sent.length;
  let sidecarWrites = 0;
  let cleared = false;
  const realOpen = fsp.open;
  // The sidecar publication is the await inside which the `dispatching` record
  // becomes durable. `/review-clear`'s synchronous part detaches the window
  // there, after the claim was persisted and before anything was sent.
  t.mock.method(fsp, "open", async (...args: Parameters<typeof realOpen>) => {
    const path = String(args[0]);
    if (path.includes(".pi-review-gate-state.json.tmp.")) {
      sidecarWrites += 1;
      // The fourth publication is the one that carries the `dispatching` claim:
      // the feedback record and the queued transmission are published earlier.
      if (sidecarWrites === 4 && !cleared) {
        cleared = true;
        void f.rt.commands.get("review-clear")?.("", f.rt.pi);
      }
    }
    return await realOpen(...args);
  });
  await f.rt.commands.get("review-now")?.("", f.rt.pi);

  assert.ok(cleared, "the clear landed during a durable state publication");
  assert.equal(f.rt.sent.length, sentBefore, "no stale reviewer feedback reached the model");
  const root = join(f.cwd, "..");
  const sidecarName = (await readdir(root)).find((name) => name.endsWith(".pi-review-gate-state.json"));
  assert.ok(sidecarName !== undefined, "the session sidecar exists");
  const saved = JSON.parse(await readFile(join(root, sidecarName!), "utf8")) as {
    state?: { pendingModelDeliveries?: Array<{ kind?: string; status?: string; diagnostic?: string }> };
  };
  const deliveries = saved.state?.pendingModelDeliveries ?? [];
  const transmission = deliveries.find((delivery) => delivery.kind === "review_transmission");
  assert.ok(transmission !== undefined, `the transmission record exists: ${JSON.stringify(deliveries)}`);
  assert.equal(transmission.status, "cancelled", "the dispatch is cancelled, never left dispatching or uncertain");
  assert.match(transmission.diagnostic ?? "", /originating review window changed/);
});
