import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { createWorkspaceSnapshot } from "../src/capture";
import { registerCommands } from "../src/commands";
import { captureReviewCheckpoint, loadReviewCheckpoint, rawReviewCheckpointRecordPath, releaseReviewCheckpoint } from "../src/review-checkpoint";
import * as checkpointModule from "../src/review-checkpoint";
import { reviewCheckpointFailureFor } from "../src/review-checkpoint-failure";
import { createEvidenceState, recordToolCallEvidence, recordToolResultEvidence } from "../src/evidence";
import { armGitCheckpoint, type GitCheckpointDescriptor } from "../src/git-checkpoint";
import { collectPausedReviewExchange, runAskReviewer, runReview, type ReviewRunInput } from "../src/review";
import { beginAgentRun, createState, recordReviewerFeedback, recordReviewerFeedbackAndArmExchange, armReviewResponseExchange, type ReviewBaseline } from "../src/state";
import { hasCapturedPrimaryActivity, hasObservedOutsideCandidate } from "../src/review-evidence";
import { fakeNeedsChangesConfig } from "./helpers";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { disposableFixtureBase } from "./helpers/scratch-fixture-base";

// #301: raw records live in this disposable agent dir's session namespace.
const checkpointScope = testCheckpointScope(disposableAgentDir(), "git-baseline-session");

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: repo, env: GIT_ENV });
  return stdout;
}

async function initRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "pi-review-gate-git-baseline-"));
  try {
    await git(repo, "init", "-q");
    await writeFile(join(repo, "README.md"), "# test\n");
    await writeFile(join(repo, "index.ts"), "before\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    return repo;
  } catch (error) {
    await rm(repo, { recursive: true, force: true });
    throw error;
  }
}

function baselineOf(descriptor: GitCheckpointDescriptor, cwd: string): ReviewBaseline {
  return { kind: "git", descriptor, cwd, capturedAt: new Date().toISOString() };
}

async function armAt(repo: string, windowId: string): Promise<GitCheckpointDescriptor> {
  const armed = await armGitCheckpoint(repo, windowId);
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  return armed.value.descriptor;
}

/** All checkpoint pin refs currently present in the repository. */
async function checkpointRefs(repo: string): Promise<string[]> {
  const out = await git(repo, "for-each-ref", "--format=%(refname)", "refs/pi-review-gate/checkpoints/");
  return out.trim() ? out.trim().split("\n") : [];
}

const config = fakeNeedsChangesConfig();

/** Raw checkpoint record directories for one workspace in a disposable scope. */
async function rawRecordNames(scope: Parameters<typeof rawReviewCheckpointRecordPath>[0], cwd: string): Promise<string[]> {
  const workspace = dirname(dirname(rawReviewCheckpointRecordPath(scope, await realpath(cwd), { windowId: "w", owner: "o" })));
  try { return (await readdir(workspace)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
test("raw parent checkpoint reviews changed binary and mode without a workspace snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-raw-parent-"));
  let readOnlyLeaf = false;
  try {
    await writeFile(join(root, "clean.txt"), "unchanged\n");
    await writeFile(join(root, "binary.bin"), Buffer.from([0, 255, 1]));
    await writeFile(join(root, "mode.txt"), "same text\n");
    if (process.platform === "win32") {
      // #833: chmod 0755 leaves a Windows file's mode unchanged, so the
      // mode-only delta here is the real read-only attribute: the frozen
      // before record must carry an actual writable 0666 leaf.
      assert.equal((await stat(join(root, "mode.txt"))).mode & 0o777, 0o666);
    }
    const captured = await captureReviewCheckpoint(root, "raw-parent", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    assert.equal(captured.value.kind, "raw");
    const before: ReviewBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: root, capturedAt: new Date().toISOString() };
    await writeFile(join(root, "binary.bin"), Buffer.from([0, 254, 1]));
    if (process.platform === "win32") {
      await chmod(join(root, "mode.txt"), 0o444);
      readOnlyLeaf = true;
      assert.equal((await stat(join(root, "mode.txt"))).mode & 0o777, 0o444);
    } else {
      await chmod(join(root, "mode.txt"), 0o755);
    }
    const output = await runReview({ cwd: root, request: "change binary and mode", before, config, checkpointScope });
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.reviewedBaseline?.kind, "checkpoint");
    assert.deepEqual(output.changes.map((change) => change.path).sort(), ["binary.bin", "mode.txt"]);
    assert.equal(output.changes.find((change) => change.path === "binary.bin")?.binary, true);
    const modeChange = output.changes.find((change) => change.path === "mode.txt");
    if (process.platform === "win32") {
      assert.equal(modeChange?.oldGitMode, "100666");
      assert.equal(modeChange?.newGitMode, "100444");
      assert.equal(modeChange?.oldContent, "same text\n");
      assert.equal(modeChange?.newContent, "same text\n");
    } else {
      assert.equal(modeChange?.newGitMode, "100755");
    }
    if (output.reviewedBaseline?.kind === "checkpoint") {
      assert.equal((await loadReviewCheckpoint(root, output.reviewedBaseline.descriptor, { scope: checkpointScope })).status, "ok");
    }
  } finally {
    if (readOnlyLeaf) await chmod(join(root, "mode.txt"), 0o666);
    await rm(root, { recursive: true, force: true });
  }
});
test("Git-ignored in-root evidence remains reviewable using its pre-checkpoint frozen value", async () => {
  const repo = await initRepo();
  try {
    await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
    await git(repo, "add", ".gitignore");
    await git(repo, "commit", "-q", "-m", "ignore candidate");
    await writeFile(join(repo, "ignored.txt"), "before\n");
    const captured = await captureReviewCheckpoint(repo, "ignored-candidate", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const evidence = createEvidenceState();
    await recordToolCallEvidence({
      state: evidence, cwd: repo, toolName: "write", toolInput: { path: "ignored.txt" },
      snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
    });
    await writeFile(join(repo, "ignored.txt"), "after\n");
    const output = await runReview({
      cwd: repo, request: "edit ignored file", config, evidence,
      before: { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() },
    });
    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    assert.deepEqual(output.changes.map((change) => change.path), ["ignored.txt"]);
    assert.equal(output.changes[0]?.newContent, "after\n");
  } finally { await rm(repo, { recursive: true, force: true }); }
});
test("nested Git-ignored evidence deletion reports a repository-root-relative path", async () => {
  // Nested within the fixture, not within the development checkout that a
  // concurrent parent review might try to capture.
  const repo = await mkdtemp(join(disposableFixtureBase(), ".nested-ignored-evidence-"));
  const cwd = join(repo, "app");
  try {
    await mkdir(cwd, { recursive: true });
    await git(repo, "init", "-q");
    await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repo, "tracked.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    await writeFile(join(repo, "ignored.txt"), "before\n");
    const captured = await captureReviewCheckpoint(cwd, "nested-ignored-deletion", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;

    const evidence = createEvidenceState();
    await recordToolCallEvidence({
      state: evidence, cwd, toolName: "write", toolInput: { path: "../ignored.txt" },
      snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
    });
    await rm(join(repo, "ignored.txt"));
    const output = await runReview({
      cwd, request: "delete ignored file", config, evidence,
      before: { kind: "checkpoint", descriptor: captured.value, cwd, capturedAt: new Date().toISOString() },
    });
    assert.equal(output.changed, true);
    assert.deepEqual(output.changes.map((change) => [change.path, change.status]), [["ignored.txt", "deleted"]]);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("/review-continue captures a repository-root checkpoint while preserving nested session cwd", async () => {
  const repo = await mkdtemp(join(disposableFixtureBase(), ".review-continue-nested-"));
  const cwd = join(repo, "nested");
  try {
    await mkdir(cwd);
    await git(repo, "init", "-q");
    await writeFile(join(repo, "baseline.txt"), "base\n");
    await git(repo, "add", "baseline.txt");
    await git(repo, "commit", "-qm", "base");
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const before = await captureReviewCheckpoint(cwd, "nested-before", { scope: checkpointScope });
    assert.equal(before.status, "ok", JSON.stringify(before));
    if (before.status !== "ok") throw new Error("fixture baseline capture failed");
    window.baseline = { kind: "checkpoint", descriptor: before.value, cwd, capturedAt: new Date().toISOString() };
    await writeFile(join(repo, "baseline.txt"), "reviewed change\n");
    const reviewed = await captureReviewCheckpoint(cwd, "nested-reviewed", { scope: checkpointScope });
    assert.equal(reviewed.status, "ok", JSON.stringify(reviewed));
    if (reviewed.status !== "ok") throw new Error("fixture reviewed capture failed");
    recordReviewerFeedbackAndArmExchange(state, {
      source: "automatic", disposition: "sent_at_cap",
      reviewedBaseline: { kind: "checkpoint", descriptor: reviewed.value, cwd, capturedAt: new Date().toISOString() },
      result: { reviewerId: "fake", verdict: "needs_changes", summary: "Correction needed", findings: [] },
    });
    const retainedBefore = window.baseline;
    const retainedResponse = window.activeExchange!.baseline;
    window.lastCappedFollowUp = "capped feedback";
    window.correctionCycles = config.maxCorrectionCycles;
    const followUps: string[] = [];
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: {
        registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
        sendUserMessage: async (message: string) => { followUps.push(message); },
      },
      cwd: () => cwd, config, state,
      onStateChanged: async () => undefined,
    });
    await commands.get("review-continue")!("", {});
    const response = window.activeExchange?.baseline;
    assert.equal(response?.kind, "checkpoint");
    if (response?.kind !== "checkpoint") throw new Error("missing response checkpoint");
    assert.equal(response.cwd, cwd);
    assert.equal(response.descriptor.kind, "git");
    if (response.descriptor.kind !== "git") throw new Error("expected Git response checkpoint");
    assert.equal(response.descriptor.checkpoint.gitDir, join(repo, ".git"));
    assert.equal(window.baseline, retainedBefore);
    assert.notEqual(response, retainedResponse);
    assert.equal(window.correctionCycles, 0);
    assert.equal(window.lastCappedFollowUp, undefined);
    assert.equal(window.reviewHistory.at(-1)?.disposition, "held_then_sent");
    assert.deepEqual(followUps, ["capped feedback"]);
    for (const descriptor of [before.value, reviewed.value, response.descriptor]) {
      assert.equal((await loadReviewCheckpoint(cwd, descriptor, { scope: checkpointScope })).status, "ok");
    }
    assert.equal((await releaseReviewCheckpoint(cwd, response.descriptor, { scope: checkpointScope })).status, "ok");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

// #803: an optional response checkpoint failure never throws out of the
// continuation or fabricates a pass. Fallback Off warns (mandatorily) and
// continues the explicitly requested correction on the retained bases, with no
// Tools only substitute and no session latch; the originating failure is queued
// on the window for the shared later settlement.
test("/review-continue with fallback Off warns on a real capture failure and continues the correction unreviewed", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-continue-capture-"));
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    process.env.GIT_CEILING_DIRECTORIES = root;
    const scope = testCheckpointScope(join(root, "agent"), "capture-retry");
    await writeFile(join(cwd, "index.ts"), "before\n");
    const before = await captureReviewCheckpoint(cwd, "retry-before", { scope });
    assert.equal(before.status, "ok", JSON.stringify(before));
    if (before.status !== "ok") throw new Error("fixture baseline capture failed");
    assert.equal(before.value.kind, "raw");
    const state = Object.assign(createState(), { checkpointScope: scope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = { kind: "checkpoint", descriptor: before.value, cwd, capturedAt: new Date().toISOString() };
    await recordToolCallEvidence({
      state: window.evidence, cwd, toolName: "write", toolInput: { path: "index.ts", content: "reviewed change\n" },
      snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
    });
    await writeFile(join(cwd, "index.ts"), "reviewed change\n");
    const reviewed = await captureReviewCheckpoint(cwd, "retry-reviewed", { scope });
    assert.equal(reviewed.status, "ok", JSON.stringify(reviewed));
    if (reviewed.status !== "ok") throw new Error("fixture reviewed capture failed");
    recordReviewerFeedbackAndArmExchange(state, {
      source: "automatic", disposition: "sent_at_cap",
      reviewedBaseline: { kind: "checkpoint", descriptor: reviewed.value, cwd, capturedAt: new Date().toISOString() },
      result: { reviewerId: "fake", verdict: "needs_changes", summary: "Correction needed", findings: [] },
    });
    window.lastCappedFollowUp = "original capped feedback";
    window.correctionCycles = 2;
    const retainedBefore = window.baseline;
    const retainedExchange = window.activeExchange;
    const retainedResponse = retainedExchange!.baseline;
    const evidence = window.evidence;
    const evidenceBefore = structuredClone(evidence);
    const historyBefore = structuredClone(window.reviewHistory);
    const followUps: string[] = [];
    const warnings: string[] = [];
    let saves = 0;
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: {
        registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
        sendUserMessage: async (message: string) => { followUps.push(message); },
      },
      cwd: () => cwd,
      config: { ...config, review: { ...config.review, evidence: { snapshotFailureFallback: false } } },
      state,
      onStateChanged: () => { saves++; },
    });
    // A sparse file exceeds the raw acquisition cap before any content buffer
    // is allocated. Historical records/root identities stay valid and loadable.
    const oversizedPath = join(cwd, "too-large.bin");
    const oversized = await open(oversizedPath, "w");
    try { await oversized.truncate(512 * 1024 * 1024 + 1); }
    finally { await oversized.close(); }
    const recordsBefore = await rawRecordNames(scope, cwd);
    // The Off warning is mandatory: without a local transport nothing is
    // admitted, recorded or latched, and the capped authorization stays retryable.
    await assert.rejects(() => commands.get("review-continue")!("", {}), /mandatory local warning transport unavailable/);
    assert.equal(window.lastCappedFollowUp, "original capped feedback");
    assert.equal(window.correctionCycles, 2);
    assert.equal(window.activeExchange, retainedExchange);
    assert.equal(window.activeExchange!.baseline, retainedResponse);
    assert.deepEqual(window.reviewHistory, historyBefore);
    assert.deepEqual(followUps, []);
    assert.equal(reviewCheckpointFailureFor(window), undefined, "a blocked continuation queues no failure");
    assert.equal(saves, 1, "the command wrapper persists the unchanged capped state even on failure");

    const ctx = { ui: { notify(message: string, type?: string) { if (type === "warning") warnings.push(message); } } };
    await commands.get("review-continue")!("", ctx);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^WARNING: Primary \/review-continue: the response checkpoint could not be captured and the snapshot-failure fallback is Off\./);
    assert.match(warnings[0]!, /Cause: response checkpoint capture failed \(raw_checkpoint_failed\): /);
    assert.match(warnings[0]!, /without a Tools only substitute/);
    assert.match(warnings[0]!, /nothing is reviewed or reported as reviewed or passed without usable snapshot evidence/);
    assert.match(warnings[0]!, /outstanding reviewer findings remain unresolved/);
    assert.doesNotMatch(warnings[0]!, /\n|Tools only \(snapshot-failure fallback\)/);
    // The explicit correction request is honored on the retained bases: no
    // fresh snapshot replaces the earlier before-state and no evidence resets.
    assert.equal(window.baseline, retainedBefore);
    assert.equal(window.activeExchange, retainedExchange);
    assert.equal(window.activeExchange!.baseline, retainedResponse);
    assert.equal(window.activeExchange!.reviewResponseMode, "correction");
    assert.equal(window.evidence, evidence);
    assert.deepEqual(window.evidence, evidenceBefore);
    assert.equal(window.lastCappedFollowUp, undefined);
    assert.equal(window.correctionCycles, 0);
    assert.equal(window.reviewHistory.at(-1)?.disposition, "held_then_sent");
    assert.equal(window.reviewHistory.at(-1)?.verdict, "needs_changes", "the outstanding verdict is not converted");
    assert.deepEqual(followUps, ["original capped feedback"]);
    assert.equal(state.primarySnapshotFallback, undefined, "fallback Off never latches Tools only");
    assert.match(reviewCheckpointFailureFor(window) ?? "", /^response checkpoint capture failed \(raw_checkpoint_failed\): /);
    assert.deepEqual(await rawRecordNames(scope, cwd), recordsBefore, "no partial or substitute response record remains");
    for (const descriptor of [before.value, reviewed.value]) {
      assert.equal((await loadReviewCheckpoint(cwd, descriptor, { scope })).status, "ok");
    }
    assert.ok(saves > 1, "the authorized correction is persisted");
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await rm(root, { recursive: true, force: true });
  }
});

// #803: fallback On with a rejected capture AND a damaged saved basis. Neither
// is evidence: the warning names both operations/reasons, Tools only latches
// for the session, the damaged record is retained (never released without
// ownership proof) and the bases are not rebased over prior work.
test("/review-continue with fallback On discloses a capture rejection and a damaged saved basis without using either", async (t) => {
  const repo = await initRepo();
  try {
    const first = await captureReviewCheckpoint(repo, "on-window", { scope: checkpointScope });
    const reviewed = await captureReviewCheckpoint(repo, "on-reviewed", { scope: checkpointScope });
    assert.equal(first.status, "ok", JSON.stringify(first));
    assert.equal(reviewed.status, "ok", JSON.stringify(reviewed));
    if (first.status !== "ok" || reviewed.status !== "ok") return;
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const windowBaseline: ReviewBaseline = { kind: "checkpoint", descriptor: first.value, cwd: repo, capturedAt: new Date().toISOString() };
    window.baseline = windowBaseline;
    recordReviewerFeedbackAndArmExchange(state, {
      source: "automatic", disposition: "sent_at_cap",
      reviewedBaseline: { kind: "checkpoint", descriptor: reviewed.value, cwd: repo, capturedAt: new Date().toISOString() },
      result: { reviewerId: "fake", verdict: "needs_changes", summary: "Correction needed", findings: [] },
    });
    const retainedResponse = window.activeExchange!.baseline;
    window.lastCappedFollowUp = "capped feedback";
    window.correctionCycles = 2;
    const refs = await checkpointRefs(repo);
    const capture = t.mock.method(checkpointModule, "captureReviewCheckpoint", async () => { throw new Error("injected capture rejection\nauthorization: Bearer SECRET_TOKEN_VALUE"); });
    const load = t.mock.method(checkpointModule, "loadReviewCheckpoint", async () => ({ status: "failed" as const, reason: "checkpoint_digest_mismatch" as const, detail: "injected damaged basis" }));
    const release = t.mock.method(checkpointModule, "releaseReviewCheckpoint");
    const warnings: string[] = [];
    const followUps: string[] = [];
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: {
        registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
        sendUserMessage: async (message: string) => { followUps.push(message); },
      },
      cwd: () => repo, config, state,
      onStateChanged: async () => undefined,
    });
    await commands.get("review-continue")!("", { ui: { notify(message: string, type?: string) { if (type === "warning") warnings.push(message); } } });
    assert.equal(capture.mock.callCount(), 1);
    assert.ok(load.mock.callCount() >= 1);
    assert.equal(release.mock.callCount(), 0, "a damaged or historical record is never released here");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^Primary \/review-continue: WARNING: Review evidence method: Tools only \(snapshot-failure fallback\)\./);
    assert.match(warnings[0]!, /Cause: response checkpoint capture failed \(rejected\): injected capture rejection/);
    assert.match(warnings[0]!, /continuation basis verification failed \(checkpoint_digest_mismatch\): injected damaged basis/);
    assert.match(warnings[0]!, /not used as review evidence and is retained unchanged/);
    assert.match(warnings[0]!, /rest of this session/, "the actual latch transition is disclosed");
    assert.doesNotMatch(warnings[0]!, /SECRET_TOKEN_VALUE|\n/);
    assert.equal(state.primarySnapshotFallback, true);
    assert.match(reviewCheckpointFailureFor(window) ?? "", /^response checkpoint capture failed \(rejected\)/);
    assert.equal(window.baseline, windowBaseline);
    assert.equal(window.activeExchange!.baseline, retainedResponse);
    assert.equal(window.activeExchange!.reviewResponseMode, "correction");
    assert.equal(window.lastCappedFollowUp, undefined);
    assert.equal(window.correctionCycles, 0);
    assert.equal(window.reviewHistory.at(-1)?.verdict, "needs_changes");
    assert.deepEqual(followUps, ["capped feedback"]);
    assert.deepEqual(await checkpointRefs(repo), refs, "no fresh snapshot is taken over prior work");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

// #803: the fallback-On warning is mandatory too. Without a local transport
// nothing is queued, delivered or latched, and the feedback stays capped.
test("/review-continue with fallback On and no warning transport stays capped without latching", async (t) => {
  const repo = await initRepo();
  try {
    const first = await captureReviewCheckpoint(repo, "on-no-transport", { scope: checkpointScope });
    assert.equal(first.status, "ok", JSON.stringify(first));
    if (first.status !== "ok") return;
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const baseline: ReviewBaseline = { kind: "checkpoint", descriptor: first.value, cwd: repo, capturedAt: new Date().toISOString() };
    window.baseline = baseline;
    window.activeExchange!.baseline = baseline;
    window.lastCappedFollowUp = "capped feedback";
    window.correctionCycles = 2;
    const historyBefore = structuredClone(window.reviewHistory);
    t.mock.method(checkpointModule, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    const followUps: string[] = [];
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: {
        registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
        sendUserMessage: async (message: string) => { followUps.push(message); },
      },
      cwd: () => repo, config, state,
      onStateChanged: async () => undefined,
    });
    await assert.rejects(() => commands.get("review-continue")!("", {}), /mandatory local warning transport unavailable/);
    assert.equal(window.lastCappedFollowUp, "capped feedback");
    assert.equal(window.correctionCycles, 2);
    assert.equal(window.baseline, baseline);
    assert.equal(window.activeExchange!.baseline, baseline);
    assert.deepEqual(window.reviewHistory, historyBefore);
    assert.deepEqual(followUps, []);
    assert.deepEqual(state.pendingModelDeliveries, []);
    assert.equal(state.primarySnapshotFallback, undefined, "an undisclosed fallback never latches");
    assert.equal(reviewCheckpointFailureFor(window), undefined, "nothing is queued");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

// #803: once armed, a recovered response descriptor belongs to window state and
// the persistence writer. An exchange change during the save (or a failed save)
// is not proof that it is unused: the window basis still references it.
for (const save of ["saved", "save-failed"] as const) {
  test(`/review-continue retains an armed recovered response checkpoint when the exchange changes during persistence (${save})`, async (t) => {
    const repo = await initRepo();
    try {
      const state = Object.assign(createState(), { checkpointScope });
      beginAgentRun(state);
      const window = state.reviewWindow!;
      const toolBasis: ReviewBaseline = { kind: "tool", cwd: repo, capturedAt: new Date().toISOString() };
      window.baseline = toolBasis;
      window.activeExchange!.baseline = toolBasis;
      window.lastCappedFollowUp = "capped feedback";
      const release = t.mock.method(checkpointModule, "releaseReviewCheckpoint");
      let changed = false;
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
      registerCommands({
        pi: {
          registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
          sendUserMessage: async () => undefined,
        },
        cwd: () => repo, config, state,
        onStateChanged: async () => {
          if (changed) return;
          changed = true;
          const armed = window.activeExchange!.baseline!;
          assert.equal(armed.kind, "checkpoint");
          window.activeExchange!.baseline = { ...armed };
          if (save === "save-failed") throw new Error("save failed");
        },
      });
      const run = commands.get("review-continue")!("", {});
      if (save === "save-failed") await assert.rejects(run, /save failed/);
      else await run;
      assert.equal(changed, true);
      assert.equal(release.mock.callCount(), 0, "no direct release after the descriptor was armed");
      // Re-read through the wider type: the command replaced the tool basis.
      const recovered = window.baseline as ReviewBaseline | undefined;
      assert.equal(recovered?.kind, "checkpoint");
      if (recovered?.kind !== "checkpoint") return;
      assert.equal((await loadReviewCheckpoint(repo, recovered.descriptor, { scope: checkpointScope })).status, "ok", "live state never points at a released checkpoint");
      release.mock.restore();
      assert.equal((await releaseReviewCheckpoint(repo, recovered.descriptor, { scope: checkpointScope })).status, "ok");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });
}

// #803: proven cancellation keeps its identity. During a failed capture it
// records, latches and warns nothing; after a successful capture, a failed
// release of the unused response record only warns and retains that record,
// never masking the cancellation.
for (const stage of ["failed-capture", "after-capture-release-failure"] as const) {
  test(`/review-continue cancellation (${stage}) preserves the capped authorization and never masks the cancellation`, async (t) => {
    const repo = await initRepo();
    try {
      const first = await captureReviewCheckpoint(repo, `cancel-${stage}`, { scope: checkpointScope });
      assert.equal(first.status, "ok", JSON.stringify(first));
      if (first.status !== "ok") return;
      const state = Object.assign(createState(), { checkpointScope });
      beginAgentRun(state);
      const window = state.reviewWindow!;
      const baseline: ReviewBaseline = { kind: "checkpoint", descriptor: first.value, cwd: repo, capturedAt: new Date().toISOString() };
      window.baseline = baseline;
      window.activeExchange!.baseline = baseline;
      window.lastCappedFollowUp = "capped feedback";
      window.correctionCycles = 2;
      const historyBefore = structuredClone(window.reviewHistory);
      const controller = new AbortController();
      const realCapture = checkpointModule.captureReviewCheckpoint;
      let responseDescriptor: Parameters<typeof releaseReviewCheckpoint>[1] | undefined;
      t.mock.method(checkpointModule, "captureReviewCheckpoint", async (...args: Parameters<typeof realCapture>) => {
        if (stage === "failed-capture") {
          controller.abort(new Error("cancelled during continuation capture"));
          return { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected" };
        }
        const captured = await realCapture(...args);
        if (captured.status === "ok") responseDescriptor = captured.value;
        controller.abort(new Error("cancelled after continuation capture"));
        return captured;
      });
      const release = t.mock.method(checkpointModule, "releaseReviewCheckpoint", async () => { throw new Error("injected release rejection"); });
      const warnings: string[] = [];
      const followUps: string[] = [];
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
      registerCommands({
        pi: {
          registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
          sendUserMessage: async (message: string) => { followUps.push(message); },
        },
        cwd: () => repo, config, state,
        onStateChanged: async () => undefined,
      });
      const ctx = { signal: controller.signal, ui: { notify(message: string, type?: string) { if (type === "warning") warnings.push(message); } } };
      await assert.rejects(() => commands.get("review-continue")!("", ctx),
        stage === "failed-capture" ? /response checkpoint capture failed \(raw_checkpoint_failed\)/ : /cancelled after continuation capture/);
      assert.equal(window.lastCappedFollowUp, "capped feedback");
      assert.equal(window.correctionCycles, 2);
      assert.equal(window.baseline, baseline);
      assert.equal(window.activeExchange!.baseline, baseline);
      assert.deepEqual(window.reviewHistory, historyBefore);
      assert.deepEqual(followUps, []);
      assert.equal(state.primarySnapshotFallback, undefined);
      assert.equal(reviewCheckpointFailureFor(window), undefined);
      if (stage === "failed-capture") {
        assert.deepEqual(warnings, []);
        assert.equal(release.mock.callCount(), 0);
        return;
      }
      assert.equal(release.mock.callCount(), 1);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /^WARNING: review gate: unused response checkpoint release failed \(rejected\): injected release rejection; the unused response checkpoint record is retained/);
      assert.ok(responseDescriptor);
      assert.equal((await loadReviewCheckpoint(repo, responseDescriptor, { scope: checkpointScope })).status, "ok", "the unreleased record is retained");
      release.mock.restore();
      assert.equal((await releaseReviewCheckpoint(repo, responseDescriptor, { scope: checkpointScope })).status, "ok");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });
}

for (const snapshotFailureFallback of [false, true]) {
  test(`/review-continue without a preserved basis stays capped (fallback=${snapshotFailureFallback})`, async () => {
    const repo = await initRepo();
    try {
      const state = Object.assign(createState(), { checkpointScope });
      beginAgentRun(state);
      const window = state.reviewWindow!;
      await recordToolCallEvidence({
        state: window.evidence, cwd: repo, toolName: "write", toolInput: { path: "index.ts", content: "unresolved\n" },
        snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
      });
      recordReviewerFeedback(state, {
        source: "automatic", disposition: "sent_at_cap",
        result: { reviewerId: "fake", verdict: "needs_changes", summary: "Correction needed", findings: [] },
      });
      window.lastCappedFollowUp = "still capped";
      window.correctionCycles = 2;
      const exchange = window.activeExchange;
      const evidence = window.evidence;
      const evidenceBefore = structuredClone(evidence);
      const history = structuredClone(window.reviewHistory);
      const refs = await checkpointRefs(repo);
      assert.deepEqual(refs, []);
      const followUps: string[] = [];
      let saves = 0;
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
      registerCommands({
        pi: {
          registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
          sendUserMessage: async (message: string) => { followUps.push(message); },
        },
        cwd: () => repo,
        config: { ...config, review: { ...config.review, evidence: { snapshotFailureFallback } } },
        state,
        onStateChanged: () => { saves++; },
      });
      await assert.rejects(() => commands.get("review-continue")!("", {}), /no preserved response basis; continuation remains capped/);
      assert.equal(window.baseline, undefined);
      assert.equal(window.activeExchange, exchange);
      assert.equal(window.activeExchange?.baseline, undefined);
      assert.equal(window.lastCappedFollowUp, "still capped");
      assert.equal(window.correctionCycles, 2);
      assert.deepEqual(window.reviewHistory, history);
      assert.equal(window.evidence, evidence);
      assert.deepEqual(window.evidence, evidenceBefore);
      assert.deepEqual(state.pendingModelDeliveries, []);
      assert.deepEqual(followUps, []);
      assert.equal(saves, 1, "the command wrapper persists the unchanged capped state even on failure");
      assert.deepEqual(await checkpointRefs(repo), refs, "no fresh checkpoint may replace the missing historical basis");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });
}
test("/review-now retains completed checkpoint when changes-requested notice fails", async () => {
  const repo = await initRepo();
  try {
    const captured = await captureReviewCheckpoint(repo, "manual-notice-baseline", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const baseline: ReviewBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() };
    window.baseline = baseline;
    window.activeExchange!.baseline = baseline;
    await writeFile(join(repo, "index.ts"), "new content\n");
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: { registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); } },
      cwd: () => repo, config, state,
    });
    const ctx = { ui: { notify(message: string) { if (message.includes("changes requested")) throw new Error("notice failed"); } } };
    await assert.rejects(() => commands.get("review-now")!("", ctx), /notice failed/);
    assert.equal(window.activeExchange?.baseline?.kind, "checkpoint");
    assert.equal((await checkpointRefs(repo)).length, 2, "recorded after-checkpoint remains pinned");
  } finally { await rm(repo, { recursive: true, force: true }); }
});
test("/review-continue retains its newly referenced capture when persistence fails", async () => {
  const repo = await initRepo();
  try {
    const captured = await captureReviewCheckpoint(repo, "continue-baseline", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const baseline: ReviewBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() };
    window.baseline = baseline;
    window.activeExchange!.baseline = baseline;
    window.lastCappedFollowUp = "feedback";
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    registerCommands({
      pi: { registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); } },
      cwd: () => repo, config, state,
      onStateChanged: () => { throw new Error("save failed"); },
    });
    await assert.rejects(() => commands.get("review-continue")!("", {}), /save failed/);
    assert.equal(window.activeExchange?.baseline?.kind, "checkpoint");
    assert.notEqual(window.activeExchange?.baseline, baseline, "failed save retains the new in-memory descriptor");
    assert.equal((await checkpointRefs(repo)).length, 2, "save failure must retain both old and new pins");
  } finally { await rm(repo, { recursive: true, force: true }); }
});
test("/review-continue rebases an existing response exchange while retaining the old pin without durable acknowledgement", async () => {
  const repo = await initRepo();
  try {
    const first = await captureReviewCheckpoint(repo, "continue-window", { scope: checkpointScope });
    const old = await captureReviewCheckpoint(repo, "continue-previous-response", { scope: checkpointScope });
    assert.equal(first.status, "ok", JSON.stringify(first));
    assert.equal(old.status, "ok", JSON.stringify(old));
    if (first.status !== "ok" || old.status !== "ok") return;
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    const windowBaseline: ReviewBaseline = { kind: "checkpoint", descriptor: first.value, cwd: repo, capturedAt: new Date().toISOString() };
    const oldResponse: ReviewBaseline = { kind: "checkpoint", descriptor: old.value, cwd: repo, capturedAt: new Date().toISOString() };
    window.baseline = windowBaseline;
    window.activeExchange!.baseline = oldResponse;
    window.lastCappedFollowUp = "feedback";
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
    let savedWithOldPin = false;
    registerCommands({
      pi: {
        registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, options.handler); },
        sendUserMessage: async () => undefined,
      },
      cwd: () => repo, config, state,
      onStateChanged: async () => {
        if (window.activeExchange?.baseline !== oldResponse && !savedWithOldPin) {
          savedWithOldPin = (await checkpointRefs(repo)).includes("refs/pi-review-gate/checkpoints/continue-previous-response/base");
        }
      },
    });
    await commands.get("review-continue")!("", {});
    assert.equal(savedWithOldPin, true, "the command handoff retains the old pin until durable ownership transfer");
    assert.equal(window.activeExchange?.baseline?.kind, "checkpoint");
    assert.notEqual(window.activeExchange?.baseline, oldResponse);
    assert.notEqual(window.activeExchange?.baseline, windowBaseline);
    const current = window.activeExchange?.baseline;
    assert.equal(current?.kind, "checkpoint");
    if (current?.kind !== "checkpoint") return;
    assert.equal(current.descriptor.kind, "git");
    if (current.descriptor.kind !== "git") return;
    // This command-only harness cannot acknowledge a durable session save.
    // The entrypoint's durable owner ledger retires the old pin after save;
    // without that ledger the command must conservatively retain it.
    assert.deepEqual((await checkpointRefs(repo)).sort(), [
      "refs/pi-review-gate/checkpoints/continue-window/base",
      "refs/pi-review-gate/checkpoints/continue-previous-response/base",
      `refs/pi-review-gate/checkpoints/${current.descriptor.checkpoint.windowId}/base`,
    ].sort());
  } finally { await rm(repo, { recursive: true, force: true }); }
});
test("unified Git checkpoint baseline settles without a workspace snapshot", async () => {
  const repo = await initRepo();
  try {
    const captured = await captureReviewCheckpoint(repo, "unified-git-parent", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    assert.equal(captured.value.kind, "git");
    await writeFile(join(repo, "index.ts"), "changed\n");
    const output = await runReview({
      cwd: repo, request: "change index", config,
      before: { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() },
    });
    assert.equal(output.result?.verdict, "needs_changes");
    assert.deepEqual(output.changes.map((change) => change.path), ["index.ts"]);
    assert.equal(output.reviewedBaseline?.kind, "checkpoint");
    assert.equal(output.reviewedBaseline?.kind === "checkpoint" ? output.reviewedBaseline.descriptor.kind : undefined, "git");
  } finally { await rm(repo, { recursive: true, force: true }); }
});
test("runReview settles a dirty Git baseline through one frozen after-checkpoint", async () => {
  const repo = await initRepo();
  try {
    // Dirty worktree at arm time: the checkpoint must capture it as baseline.
    await writeFile(join(repo, "dirty.txt"), "already dirty\n");
    const before = await armAt(repo, "w-dirty");

    await writeFile(join(repo, "index.ts"), "after\n");
    await writeFile(join(repo, "new.txt"), "added\n");

    const output = await runReview({
      cwd: repo,
      request: "change index",
      before: baselineOf(before, repo),
      config,
    });

    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    const byPath = new Map(output.changes.map((c) => [c.path, c]));
    assert.equal(byPath.get("index.ts")?.status, "modified");
    assert.equal(byPath.get("new.txt")?.status, "added");
    // The dirty-at-arm file is part of the baseline: not reported as changed.
    assert.equal(byPath.has("dirty.txt"), false);
    assert.equal(byPath.has("README.md"), false);

    // Ownership transferred: the frozen after-baseline is returned and its
    // pin stays in place (a later lifecycle slice owns save-before-release).
    assert.equal(output.reviewedBaseline?.kind, "git");
    const refs = await checkpointRefs(repo);
    assert.deepEqual(refs.sort(), [
      "refs/pi-review-gate/checkpoints/w-dirty/base",
      `refs/pi-review-gate/checkpoints/${(output.reviewedBaseline as { descriptor: GitCheckpointDescriptor }).descriptor.windowId}/base`,
    ].sort());
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("distinct Git window and exchange baselines compare against the same frozen after", async () => {
  const repo = await initRepo();
  try {
    // Baseline A: a.txt dirty at "v1".
    await writeFile(join(repo, "a.txt"), "v1\n");
    const descA = await armAt(repo, "w-a");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "second");
    // Baseline B: a.txt dirty at "v2" (a.txt changed between A and B).
    // Match the cached size/mtime exactly and age the live index. A newly
    // copied index would be newer and falsely consider this entry clean.
    await git(repo, "config", "core.trustctime", "false");
    const fixed = new Date((Math.floor(Date.now() / 1000) - 60) * 1000);
    await utimes(join(repo, "a.txt"), fixed, fixed);
    await git(repo, "add", "a.txt");
    const cached = await stat(join(repo, "a.txt"));
    await utimes(join(repo, ".git", "index"), new Date(cached.mtimeMs - 2000), new Date(cached.mtimeMs - 2000));
    await writeFile(join(repo, "a.txt"), "v2\n");
    await utimes(join(repo, "a.txt"), cached.atime, cached.mtime);
    assert.equal((await stat(join(repo, "a.txt"))).mtimeMs, cached.mtimeMs);
    const descB = await armAt(repo, "w-b");

    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = baselineOf(descA, repo);
    assert.ok(window.activeExchange);
    window.activeExchange.baseline = baselineOf(descB, repo);

    // After both baselines: a.txt untouched (still "v2"), c.txt added.
    await writeFile(join(repo, "c.txt"), "c\n");

    const output = await runReview({
      cwd: repo,
      request: "change c",
      before: window.baseline,
      config,
      window,
    });

    assert.equal(output.changed, true);
    // Window view (vs A): a.txt v1 -> v2 plus the new file.
    const windowPaths = output.changes.map((c) => c.path).sort();
    assert.deepEqual(windowPaths, ["a.txt", "c.txt"]);
    // Exchange view (vs B): only the new file — settled from the SAME frozen
    // after-checkpoint, not a second live inspection.
    const exchange = window.exchanges.at(-1);
    assert.ok(exchange, "the active exchange is completed by the review");
    assert.deepEqual(exchange.workspaceChanges.map((c) => c.path).sort(), ["c.txt"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("binary, symlink, mode, and untracked changes are reviewed from the Git delta", async () => {
  const repo = await initRepo();
  try {
    if (process.platform !== "win32") {
      await writeFile(join(repo, "bin.dat"), randomBytes(64).toString("binary"));
      await symlink("README.md", join(repo, "link.lnk"));
      await writeFile(join(repo, "mode.txt"), "m\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-q", "-m", "assets");
    }
    const before = await armAt(repo, "w-types");

    await writeFile(join(repo, "untracked.txt"), "new\n");
    if (process.platform !== "win32") {
      await writeFile(join(repo, "bin.dat"), randomBytes(64).toString("binary"));
      await rm(join(repo, "link.lnk"));
      await symlink("mode.txt", join(repo, "link.lnk"));
      await chmod(join(repo, "mode.txt"), 0o755);
    }

    const output = await runReview({
      cwd: repo,
      request: "mixed change types",
      before: baselineOf(before, repo),
      config,
    });

    assert.equal(output.changed, true);
    const byPath = new Map(output.changes.map((c) => [c.path, c]));
    assert.equal(byPath.get("untracked.txt")?.status, "added");
    if (process.platform !== "win32") {
      assert.equal(byPath.has("bin.dat"), true, "binary change is reviewable");
      assert.equal(byPath.has("link.lnk"), true, "symlink retarget is reviewable");
      assert.equal(byPath.has("mode.txt"), true, "mode-only change stays visible");
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("no-change Git review releases the orphan after pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-nochange");

    const output = await runReview({
      cwd: repo,
      request: "nothing changed",
      before: baselineOf(before, repo),
      config,
    });

    assert.equal(output.changed, false);
    assert.equal(output.noReviewReason, "no_initial_changes");
    assert.equal(output.reviewedBaseline, undefined);
    // The ephemeral after pin is released; only the window baseline remains.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-nochange/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// #803: a damaged legacy Git baseline is a typed evidence outcome, never a
// stack trace, never a trusted response basis, and never new checkpoint state.
for (const fallback of [true, false]) {
  const policy = { toolOnly: false, snapshotFailureFallback: fallback, scope: "worktree" as const };
  test(`missing before pin settles as a typed evidence failure without new state (fallback ${fallback ? "On" : "Off"})`, async () => {
    const repo = await initRepo();
    try {
      const before = await armAt(repo, "w-missing");
      // Simulate a lost pin (e.g., manual ref deletion): the baseline can no
      // longer be verified.
      await git(repo, "update-ref", "-d", "refs/pi-review-gate/checkpoints/w-missing/base", before.base);
      await writeFile(join(repo, "index.ts"), "after\n");
      const notices: string[] = [];
      const output = await runReview({
        cwd: repo, request: "change index", before: baselineOf(before, repo), config,
        evidencePolicy: policy, notify: (message) => { notices.push(message); },
      });
      assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "pin_ref_missing" });
      assert.doesNotMatch(output.evidenceCoverageNotice ?? "", /refs\/|\.git|record\.json/, "only operation/reason is disclosed");
      if (fallback) {
        assert.equal(output.evidenceMethod, "tool-only-fallback");
        assert.equal(output.result?.verdict, "needs_changes", "the configured reviewer still runs");
        assert.equal(output.reviewedBaseline?.kind, "tool", "the damaged descriptor is never the response basis");
        assert.match(output.evidenceCoverageNotice ?? "", /no snapshot coverage/);
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(output.changed, true, "no change state is claimed");
        assert.equal(output.result, undefined);
        assert.equal(output.reviewedBaseline, undefined);
        assert.match(notices.join("\n"), /^WARNING: Review disabled: review snapshot evidence was unavailable \(baseline_verification: pin_ref_missing\)/m);
      }
      // Verification precedes arming: no new checkpoint state was created.
      assert.deepEqual(await checkpointRefs(repo), []);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
  test(`corrupted before record settles as a typed digest failure without arming (fallback ${fallback ? "On" : "Off"})`, async () => {
    const repo = await initRepo();
    try {
      const before = await armAt(repo, "w-corrupt");
      const recordPath = join(repo, ".git", "pi-review-gate", "checkpoints", "w-corrupt", `arm-${before.armId}`, "record.json");
      const original = await readFile(recordPath);
      await writeFile(recordPath, Buffer.concat([original, Buffer.from("x")]));
      const output = await runReview({ cwd: repo, request: "change index", before: baselineOf(before, repo), config, evidencePolicy: policy });
      assert.equal(output.evidenceFailure?.operation, "baseline_verification");
      assert.match(output.evidenceFailure?.reason ?? "", /^[a-z_]+$/);
      assert.equal(fallback ? output.reviewedBaseline?.kind : output.noReviewReason, fallback ? "tool" : "snapshot_evidence_unavailable");
      // The record is kept for recovery visibility; no new pin was armed.
      assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-corrupt/base"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
}
test("collectPausedReviewExchange settles a Git exchange baseline and releases its pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-paused");

    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = baselineOf(before, repo);
    assert.ok(window.activeExchange);
    window.activeExchange.baseline = baselineOf(before, repo);

    await writeFile(join(repo, "file.txt"), "changed after pause\n");

    await collectPausedReviewExchange({ cwd: repo, config, window });

    const exchange = window.exchanges.at(-1);
    assert.ok(exchange, "the paused exchange is completed");
    assert.deepEqual(exchange.workspaceChanges.map((c) => c.path), ["file.txt"]);
    // Ephemeral after pin released after the artifacts were written.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-paused/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("a paused settlement deferred to a newer run completes nothing and releases its after pin (#1079)", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-paused-defer");
    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = baselineOf(before, repo);
    const active = window.activeExchange;
    assert.ok(active);
    active.baseline = baselineOf(before, repo);
    window.bundleDir = join(repo, ".paused-bundle");
    await writeFile(join(repo, "file.txt"), "changed after pause\n");

    // The newer run "starts" once the settlement holds its ephemeral after pin,
    // read synchronously, so the deferral provably lands with a pin to release.
    const pinsNow = (): string[] => execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/pi-review-gate/checkpoints/"],
      { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim().split("\n").filter(Boolean);
    const checks: Array<{ newer: boolean; pins: number }> = [];
    const outcome = await collectPausedReviewExchange({
      cwd: repo, config, window,
      deferCompletion: () => {
        const pins = pinsNow().length;
        const newer = pins > 1;
        checks.push({ newer, pins });
        return newer;
      },
    });

    assert.deepEqual(outcome, { deferredReason: "newer_run" }, "the typed deferred outcome is returned");
    assert.deepEqual(checks, [{ newer: false, pins: 1 }, { newer: true, pins: 2 }],
      "consulted at the claim, and again immediately before commit while the after pin was held");
    assert.equal(window.activeExchange, active, "the exchange stays active for the newer run");
    assert.equal(window.exchanges.length, 0, "nothing is completed");
    await assert.rejects(readdir(window.bundleDir), { code: "ENOENT" }, "no artifacts are written");
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-paused-defer/base"],
      "the ephemeral after pin is released through the ordinary release path");

    // The newer run's settlement then completes the same exchange normally
    // (without the never-created bundle, which only proved no write above).
    delete window.bundleDir;
    assert.equal(await collectPausedReviewExchange({ cwd: repo, config, window, deferCompletion: () => false }), undefined);
    assert.equal(window.exchanges.at(-1)?.sequence, active.sequence);
    assert.deepEqual(window.exchanges.at(-1)?.workspaceChanges.map((c) => c.path), ["file.txt"]);
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-paused-defer/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
/** #1138: a live window whose claim is held by a paused settlement until `release`. */
async function heldReviewWindow(t: TestContext, name: string, ownerCompletes = false) {
  const repo = await initRepo();
  const captured = await captureReviewCheckpoint(repo, name, { scope: checkpointScope });
  assert.equal(captured.status, "ok", JSON.stringify(captured));
  if (captured.status !== "ok") throw new Error("unreachable");
  const before: ReviewBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() };
  const state = Object.assign(createState(), { checkpointScope });
  beginAgentRun(state);
  const window = state.reviewWindow!;
  window.baseline = before;
  const active = window.activeExchange!;
  active.baseline = before;
  await writeFile(join(repo, "index.ts"), "after\n");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let hold = true;
  const realAfter = checkpointModule.captureReviewAfterCheckpoint;
  t.mock.method(checkpointModule, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realAfter>) => {
    if (hold) { hold = false; enter(); await gate; }
    return await realAfter(...args);
  });
  let checks = 0;
  const owner = collectPausedReviewExchange({
    cwd: repo, config, window, checkpointScope, deferCompletion: () => !ownerCompletes && ++checks > 1,
  });
  // Reviews still waiting when a test fails are settled before the repository
  // they review is removed.
  const reviews: Promise<unknown>[] = [];
  t.after(async () => {
    release();
    await owner.catch(() => undefined);
    await Promise.allSettled(reviews);
    await rm(repo, { recursive: true, force: true });
  });
  await entered;
  const updates: string[] = [];
  const review = (waitForWindowOwner?: ReviewRunInput["waitForWindowOwner"], signal?: AbortSignal) => {
    const pending = runReview({
      cwd: repo, request: "change index", before, config, window, checkpointScope, signal,
      allowGitBaselineReplacement: true, waitForWindowOwner, onUpdate: (message) => { updates.push(message); },
    });
    reviews.push(pending);
    return pending;
  };
  return { window, active, owner, release, review, updates };
}

/** Whether a promise is still pending after a short real delay. */
async function staysPending(promise: Promise<unknown>): Promise<boolean> {
  return await Promise.race([promise.then(() => false, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100))]);
}

test("runReview waits for its window's owner only when asked to, then reviews exclusively (#1138)", async (t) => {
  const f = await heldReviewWindow(t, "wait-review");
  await assert.rejects(f.review(), /already has a review in progress/, "an explicit review is still refused");
  let deferChecks = 0;
  const review = f.review({ isActive: () => true, deferAfterWait: () => { deferChecks += 1; return false; } });
  assert.equal(await staysPending(review), true, "the opted-in review waits");
  assert.equal(deferChecks, 0, "and is not asked to defer before it holds the claim");
  assert.deepEqual(f.updates, ["waiting for the review window to be released"]);
  f.release();
  assert.deepEqual(await f.owner, { deferredReason: "newer_run" });
  const output = await review;
  assert.equal(deferChecks, 1);
  assert.equal(output.result?.verdict, "needs_changes", "the reviewer ran after the owner released");
  assert.equal(output.settledExchange?.sequence, f.active.sequence);
  assert.equal(f.updates[1], "reviewing changes");
  // Without a wait the option changes nothing, including the deferral.
  const unwaited = await f.review({ isActive: () => true, deferAfterWait: () => { deferChecks += 1; return true; } });
  assert.equal(deferChecks, 1, "deferral is consulted only after a wait");
  assert.ok(unwaited.result);
});

for (const ending of ["abort", "inactive session"] as const) test(`runReview stops waiting for its window's owner on ${ending} (#1138)`, async (t) => {
  const f = await heldReviewWindow(t, `wait-${ending === "abort" ? "abort" : "inactive"}`);
  const controller = new AbortController();
  let active = true;
  const review = f.review({ isActive: () => active }, controller.signal);
  assert.equal(await staysPending(review), true);
  if (ending === "abort") controller.abort("manual");
  else active = false;
  const output = await review;
  assert.equal(output.result?.error, "aborted", "a wait that ended is a cancellation, never a verdict");
  assert.equal(output.settledExchange, undefined);
  assert.equal(f.window.activeExchange, f.active, "the exchange stays active");
  await assert.rejects(f.review(), /already has a review in progress/, "and the owner still holds its claim");
});

for (const overtaken of [true, false]) test(`runReview reviews nothing after a wait when ${overtaken ? "a newer run started" : "the owner completed its exchange"} (#1138)`, async (t) => {
  const f = await heldReviewWindow(t, overtaken ? "wait-defer" : "wait-completed", !overtaken);
  const review = f.review({ isActive: () => true, deferAfterWait: () => overtaken });
  assert.equal(await staysPending(review), true);
  f.release();
  await f.owner;
  assert.deepEqual(await review, {
    changed: true, changes: [], noReviewReason: overtaken ? "superseded_by_newer_run" : "window_changed_while_waiting",
  }, "no verdict, no artifact, and no claim of an unchanged workspace");
  assert.equal(f.window.bundleDir, undefined, "no bundle was written");
  assert.equal(f.window.activeExchange, overtaken ? f.active : undefined);
  assert.equal(f.window.exchanges.length, overtaken ? 0 : 1, "only the owner can have completed the exchange");
  if (overtaken) {
    // The claim was released with it, so the newer run's settlement is not refused.
    assert.equal((await f.review()).settledExchange?.sequence, f.active.sequence);
  }
});

test("runAskReviewer settles a Git baseline and releases its ephemeral pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-ask");

    await writeFile(join(repo, "index.ts"), "after\n");

    const output = await runAskReviewer({
      cwd: repo,
      question: "is this okay?",
      request: "ask about the change",
      before: baselineOf(before, repo),
      config,
    });

    assert.ok(output.result, "the reviewer answered");
    const byPath = new Map(output.changes.map((c) => [c.path, c]));
    assert.equal(byPath.get("index.ts")?.status, "modified");
    // A reviewer question never transfers ownership: the pin is released.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-ask/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("legacy raw snapshot input keeps existing settle semantics through the union", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-git-legacy-"));
  try {
    await writeFile(join(dir, "index.ts"), "before\n");
    const before = await createWorkspaceSnapshot(dir, {
      maxFileBytes: config.maxFileBytes,
      maxSnapshotBytes: config.maxSnapshotBytes,
    });
    await writeFile(join(dir, "index.ts"), "after\n");

    const output = await runReview({
      cwd: dir,
      request: "change index",
      before,
      config,
    });

    assert.equal(output.changed, true);
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(output.reviewedBaseline?.kind, "snapshot");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("post-arm settle failure releases the ephemeral after pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-invalid-limit");
    await writeFile(join(repo, "index.ts"), "after\n");

    // buildGitReviewDelta validates its limits and throws AFTER the checkpoint
    // is armed; the release guard must reclaim the freshly armed pin.
    await assert.rejects(
      runReview({
        cwd: repo,
        request: "change index",
        before: baselineOf(before, repo),
        config: { ...config, maxPatchBytes: Number.NaN },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Invalid Git review limit: maxPatchBytes/);
        return true;
      },
    );
    // No orphan after pin: only the window baseline remains.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-invalid-limit/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("paused exchange settle failure releases the ephemeral after pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-paused-fail");

    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = baselineOf(before, repo);
    assert.ok(window.activeExchange);
    window.activeExchange.baseline = baselineOf(before, repo);

    await writeFile(join(repo, "file.txt"), "changed after pause\n");
    // Force the artifact write to fail: bundleDir points at a regular file.
    const blocker = join(repo, "bundle-blocker");
    await writeFile(blocker, "x\n");
    window.bundleDir = blocker;

    await assert.rejects(
      collectPausedReviewExchange({ cwd: repo, config, window }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        return true;
      },
    );
    // The ephemeral after pin was released despite the artifact failure.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-paused-fail/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});


test("a completed Git pass transfers after-baseline ownership to the response exchange", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-handoff");
    await writeFile(join(repo, "index.ts"), "after\n");

    const state = Object.assign(createState(), { checkpointScope });
    beginAgentRun(state);
    const window = state.reviewWindow!;
    window.baseline = baselineOf(before, repo);

    const output = await runReview({
      cwd: repo,
      request: "change index",
      before: window.baseline,
      config,
      window,
    });
    assert.equal(output.changed, true);
    const reviewed = output.reviewedBaseline;
    assert.ok(reviewed);
    assert.equal(reviewed.kind, "git");
    const afterWindowId = reviewed.kind === "git" ? reviewed.descriptor.windowId : "";
    assert.ok(afterWindowId);

    // Handoff contract: the caller records the returned after-baseline on the
    // response exchange; from then on the pin is owned by persisted state and
    // must survive (no release in this path).
    recordReviewerFeedbackAndArmExchange(state, {
      result: output.result!,
      reviewerResults: output.reviewerResults,
      reviewSequence: output.reviewSequence,
      source: "manual",
      disposition: "sent_for_correction",
      reviewedBaseline: reviewed,
    });
    const exchange = state.reviewWindow!.activeExchange;
    assert.ok(exchange);
    assert.equal(exchange.baseline?.kind, "git");
    assert.equal(
      exchange.baseline?.kind === "git" ? exchange.baseline.descriptor.windowId : undefined,
      afterWindowId,
    );
    const refs = await checkpointRefs(repo);
    assert.ok(refs.includes(`refs/pi-review-gate/checkpoints/${afterWindowId}/base`));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("ask-reviewer evidence failure after settlement releases the ephemeral after pin", async () => {
  const repo = await initRepo();
  try {
    const before = await armAt(repo, "w-evidence-fail");
    await writeFile(join(repo, "index.ts"), "after\n");

    // Make candidate iteration throw: a deterministic evidence-collection
    // failure that occurs AFTER the after-checkpoint has been armed.
    const evidence = createEvidenceState();
    Object.defineProperty(evidence.candidates, "values", {
      value: () => { throw new Error("synthetic evidence collection failure"); },
    });

    await assert.rejects(
      runAskReviewer({
        cwd: repo,
        question: "is this okay?",
        request: "ask about the change",
        before: baselineOf(before, repo),
        config,
        evidence,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /synthetic evidence collection failure/);
        return true;
      },
    );
    // No orphan after pin: only the window baseline remains.
    assert.deepEqual(await checkpointRefs(repo), ["refs/pi-review-gate/checkpoints/w-evidence-fail/base"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

/** Primary same-pass review-root and identity classification (#316 review). */
test("Primary outside-root scope uses the enclosing Git review root independently of the path-resolution cwd", async () => {
  const repo = await initRepo();
  const packageA = join(repo, "package-a");
  try {
    await mkdir(packageA);
    await mkdir(join(repo, "package-b"));
    await writeFile(join(packageA, "index.ts"), "package a\n");
    await writeFile(join(repo, "package-b", "file.ts"), "package b\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "two packages");
    // A raw checkpoint captured from the subdirectory is rooted at the
    // enclosing repository top level, exactly like the integrated review path.
    const captured = await captureReviewCheckpoint(packageA, "post-pass-root", { scope: checkpointScope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") return;
    const passBaseline: ReviewBaseline = {
      kind: "checkpoint", descriptor: captured.value, cwd: packageA, capturedAt: new Date().toISOString(),
    };
    const calls = join(repo, "review-calls.txt");
    const config: ReturnType<typeof fakeNeedsChangesConfig> = {
      ...fakeNeedsChangesConfig(),
      externalAgents: {
        reviewing: {
          adapter: "generic-cli",
          command: process.execPath,
          review: {
            args: ["-e", [
              "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');",
              "process.stdin.on('data',c=>prompt+=c);",
              "process.stdin.on('end',()=>{fs.appendFileSync(" + JSON.stringify(calls) + ",JSON.stringify(prompt)+'\\n');process.stdout.write(JSON.stringify({verdict:'pass',summary:'reviewed passed',findings:[]}));});",
            ].join("")],
            timeoutMs: 15_000,
          },
        },
      },
      review: { activeReviewers: [{ source: "external", id: "reviewing" }] },
    };
    const reviewCandidate = async (candidate: string) => {
      const state = createState();
      beginAgentRun(state);
      state.reviewWindow!.baseline = passBaseline;
      state.reviewWindow!.activeExchange!.baseline = passBaseline;
      recordReviewerFeedback(state, {
        result: { verdict: "pass", summary: "prior pass", findings: [], reviewerId: "reviewing" },
        source: "automatic",
        disposition: "sent_for_observation",
      });
      armReviewResponseExchange(state, passBaseline);
      const evidence = state.reviewWindow!.evidence;
      const toolInput = { path: candidate };
      await recordToolCallEvidence({
        state: evidence, cwd: packageA, toolName: "write", toolInput,
        snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
        exchangeSequence: state.reviewWindow!.activeExchange!.sequence,
      });
      return runReview({
        cwd: packageA, request: "confirm the passing review", before: passBaseline,
        config, evidence, window: state.reviewWindow, correctionAttemptCount: 0,
        requireNewToolActivity: true, checkpointScope,
      });
    };

    // Scope classification resolves the candidate against the path-resolution
    // cwd and classifies it against the enclosing review root.
    const writeCall = (candidate: string) => ({
      sequence: 1, phase: "tool_call" as const, toolName: "write", summary: "write",
      candidatePaths: [candidate], riskSignals: [],
    });
    assert.equal(hasObservedOutsideCandidate(writeCall("../package-b/file.ts"), packageA, repo), false,
      "a sibling package inside the enclosing review root is not an outside-root candidate");
    assert.equal(hasObservedOutsideCandidate(writeCall("../../outside-candidate.ts"), packageA, repo), true,
      "a true outside-root identity is an outside-root candidate");

    // #754: a known write after a pass is reviewable work even when it left the
    // workspace unchanged, inside or outside the review root; each response
    // invokes exactly one reviewer.
    const inside = await reviewCandidate("../package-b/file.ts");
    await inside.releaseReviewedBaseline?.();
    assert.equal(inside.result?.verdict, "pass", "an unchanged in-root known write after a pass is reviewed");
    assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 1);

    const outside = await reviewCandidate("../../outside-candidate.ts");
    await outside.releaseReviewedBaseline?.();
    assert.equal(outside.result?.verdict, "pass");
    assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 2,
      "a true outside-root identity still invokes exactly one reviewer");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("Primary activity classification never resolves a redacted display spelling as an original identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-redacted-identity-"));
  try {
    const packageA = join(root, "repo", "package-a");
    await mkdir(packageA, { recursive: true });
    const evidence = createEvidenceState();
    const toolInput = { path: "../token=value/../package-a/index.ts" };
    await recordToolCallEvidence({
      state: evidence, cwd: packageA, toolName: "write", toolInput,
      snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes },
      exchangeSequence: 1,
    });
    recordToolResultEvidence({ state: evidence, toolName: "write", toolInput, result: "written", exchangeSequence: 1 });
    const events = evidence.events;
    // The original spelling normalizes inside the resolution root; the retained
    // display projection would redact the sensitive segment into a marker.
    assert.equal(hasCapturedPrimaryActivity(evidence, events, packageA, packageA, 1), false,
      "the unchanged identity stays in-root");
    const displayOnly: typeof events = [{
      sequence: 9, phase: "tool_result", toolName: "write", summary: "",
      candidatePaths: ["../token=[REDACTED]"], riskSignals: [], isError: false,
    }];
    assert.equal(hasObservedOutsideCandidate(displayOnly[0]!, packageA, join(root, "repo")), false,
      "a redacted marker is never resolved as a file identity");
    assert.equal(hasCapturedPrimaryActivity(evidence, displayOnly, packageA, packageA, 1), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
