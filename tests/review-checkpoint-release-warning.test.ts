/**
 * #803 (release slice): releasing a review run's own ephemeral after-checkpoint
 * is cleanup, never a review outcome. Every path below is exercised through the
 * real settlement path — real Git/raw checkpoints, a real reviewer process, the
 * real unified and legacy Git settlement pipelines, the real paused-exchange and
 * reviewer-question paths — with only the final release step forced to fail.
 *
 * The assertions are deliberately about what must NOT change: a completed
 * snapshot verdict, a no-review verdict, an original non-cleanup failure, and
 * the retained checkpoint record. What must change is that the cleanup problem
 * surfaces as one prominent, bounded, redacted warning instead of an error.
 *
 * Fixtures are synthetic and owned by each test: disposable repositories in the
 * system temporary directory and disposable Pi agent-data directories.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";

import { armGitCheckpoint } from "../src/git-checkpoint";
import { truncateDetail } from "../src/checkpoint/errors";
import { SCRATCH_SUBDIR } from "../src/checkpoint/record";
import { runAskReviewer, collectPausedReviewExchange, runReview } from "../src/review";
import { captureReviewCheckpoint, rawReviewCheckpointRecordPath, type ReviewCheckpointDescriptor, type ReviewCheckpointScope } from "../src/review-checkpoint";
import { ephemeralCheckpointReleaseWarning } from "../src/review-evidence";
import * as checkpoints from "../src/review-checkpoint";
import { beginAgentRun, createState, rememberUserRequest, setReviewWindowCheckpointBaseline, type GitCheckpointBaseline, type UnifiedReviewBaseline } from "../src/state";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { fakeNeedsChangesConfig } from "./helpers";

const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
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
  const repo = await mkdtemp(join(tmpdir(), "prg-release-warning-"));
  try {
    await git(repo, "init", "-q");
    await writeFile(join(repo, "base.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "base");
    return await realpath(repo);
  } catch (error) {
    await rm(repo, { recursive: true, force: true });
    throw error;
  }
}

async function checkpointRefs(repo: string): Promise<string[]> {
  const out = await git(repo, "for-each-ref", "--format=%(refname)", "refs/pi-review-gate/checkpoints/");
  return out.trim() ? out.trim().split("\n") : [];
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

/** A reviewer that passes and records that it actually ran. */
function reviewerConfig(promptPath: string, invocationPath: string) {
  return fakeNeedsChangesConfig({
    retainBundles: "never",
    externalAgents: {
      "release-warning-pass": {
        adapter: "generic-cli",
        command: process.execPath,
        args: [],
        review: {
          args: ["-e", [
            "const fs=require('node:fs');let input='';",
            "process.stdin.on('data',chunk=>input+=chunk);",
            "process.stdin.on('end',()=>{",
            `fs.appendFileSync(${JSON.stringify(invocationPath)},'ran\\n');`,
            `fs.writeFileSync(${JSON.stringify(promptPath)},input);`,
            "process.stdout.write(JSON.stringify({verdict:'pass',summary:'work reviewed',findings:[]}));",
            "});",
          ].join("")],
          timeoutMs: 15000,
        },
      },
    },
    review: { activeReviewers: [{ source: "external", id: "release-warning-pass" }] },
  });
}

async function unifiedBaseline(repo: string, scope: ReviewCheckpointScope): Promise<UnifiedReviewBaseline> {
  const captured = await captureReviewCheckpoint(repo, `baseline-${randomUUID()}`, { scope });
  assert.equal(captured.status, "ok", JSON.stringify(captured));
  if (captured.status !== "ok") throw new Error("baseline capture failed");
  return { kind: "checkpoint", descriptor: captured.value, cwd: repo, capturedAt: new Date().toISOString() };
}

test("ordinary Git release keeps a published record and pin when locked verification refuses", async (t) => {
  const repo = await initRepo();
  const scope = testCheckpointScope(disposableAgentDir(), "locked-release-verification");
  try {
    const { descriptor } = await unifiedBaseline(repo, scope);
    assert.equal(descriptor.kind, "git");
    const { gitDir, windowId, armId } = descriptor.checkpoint;
    const recordPath = join(gitDir, SCRATCH_SUBDIR, windowId, `arm-${armId}`, "record.json");
    const lockPath = join(gitDir, "pi-review-gate", "checkpoint-pin-locks", windowId);
    const initialRefs = await checkpointRefs(repo);
    const altered = Buffer.from(await readFile(recordPath));
    assert.ok(altered.length > 0);
    altered[0] = altered[0]! ^ 1;
    const open = fsp.open;
    let loads = 0;
    t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === recordPath) {
        loads += 1;
        if (loads === 2) {
          assert.ok(await exists(lockPath), "the second proof runs while holding the pin lock");
          await writeFile(recordPath, altered);
        }
      }
      return open(...args);
    });

    const released = await checkpoints.releaseReviewCheckpoint(repo, descriptor, { scope });
    assert.equal(loads, 2, "the ordinary release rechecks the published record after preflight");
    assert.equal(released.status, "failed");
    assert.equal(released.reason, "checkpoint_digest_mismatch");
    assert.deepEqual(await readFile(recordPath), altered, "the unverified record remains available for inspection");
    assert.deepEqual(await checkpointRefs(repo), initialRefs, "the verified pin is retained when its record proof fails");
    assert.equal(await exists(lockPath), false, "the owned lock is released normally");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("normal Git review warns when actual arm scratch removal fails after pin deletion", async (t) => {
  const repo = await initRepo();
  const scope = testCheckpointScope(disposableAgentDir(), "failed-arm-removal");
  const notices: string[] = [];
  try {
    const before = await unifiedBaseline(repo, scope);
    assert.equal(before.descriptor.kind, "git");
    const initialRefs = await checkpointRefs(repo);
    await writeFile(join(repo, "base.txt"), "edited\n");
    const scratch = join(repo, ".git", SCRATCH_SUBDIR);
    let refused: string | undefined;
    const remove = fsp.rm;
    t.mock.method(fsp, "rm", async (...args: Parameters<typeof remove>) => {
      const path = String(args[0]);
      if (dirname(dirname(path)) === scratch && /[/\\]arm-[^/\\]+$/.test(path)) {
        refused = path;
        throw Object.assign(new Error("fixture denied owned arm removal"), { code: "EACCES" });
      }
      return remove(...args);
    });
    const output = await runReview({ cwd: repo, request: "review the edit", before,
      config: reviewerConfig(join(repo, ".git", "prompt"), join(repo, ".git", "calls")),
      checkpointScope: scope, notify: (notice) => { notices.push(notice); } });
    assert.equal(output.evidenceMethod, "snapshot");
    assert.equal(output.result?.verdict, "pass");
    // The caller returns the after-basis rather than transferring it to a window.
    await output.releaseReviewedBaseline?.();
    assert.ok(refused && await exists(join(refused, "record.json")), "the actual arm removal was refused");
    assert.deepEqual(await checkpointRefs(repo), initialRefs, "only the after pin was removed");
    assert.match(notices.join("\n"), /cleanup_unconfirmed.*arm scratch removal failed/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

/** Force every owned ephemeral release to fail as an unconfirmed cleanup. The
 * detail carries a credential-shaped value and an overlong tail so the warning
 * is proven redacted and bounded as well as prominent. */
function mockUnconfirmedRelease(t: TestContext, detail: string): () => number {
  let releases = 0;
  t.mock.method(checkpoints, "releaseReviewCheckpoint", async () => {
    releases += 1;
    return { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail };
  });
  return () => releases;
}

function collector(): { messages: string[]; notify: (message: string) => void } {
  const messages: string[] = [];
  return { messages, notify: (message: string): void => { messages.push(message); } };
}

function releaseWarnings(messages: string[]): string[] {
  return messages.filter((message) => message.startsWith("WARNING: Review checkpoint cleanup:"));
}

/** The warning must never assert what became of the record: a failed release
 * outcome cannot establish that the record survived. */
function assertNoRetentionClaim(warning: string): void {
  assert.doesNotMatch(warning, /was retained|was not deleted|record was removed|removed successfully/);
  assert.match(warning, /The release could not be confirmed/);
  assert.match(warning, /verify it before assuming it was removed/);
}
for (const snapshotFailureFallback of [true, false]) {
  const policy = snapshotFailureFallback ? "On" : "Off";

  test(`a completed snapshot pass survives an unconfirmed ephemeral release with fallback ${policy}`, async (t) => {
    const repo = await initRepo();
    const scope = testCheckpointScope(disposableAgentDir(), `pass-${policy}`);
    const promptPath = join(repo, "prompt.md");
    const invocationPath = join(repo, "reviewer-invocations.log");
    const config = reviewerConfig(promptPath, invocationPath);
    const secret = "super-secret-token-value";
    const detail = `owned release could not be confirmed token=${secret} ${"x".repeat(2000)}`;
    try {
      const releases = mockUnconfirmedRelease(t, detail);
      const baseline = await unifiedBaseline(repo, scope);
      const refsBefore = await checkpointRefs(repo);
      await writeFile(join(repo, "changed.txt"), "release warning change\n");
      const notices = collector();
      const output = await runReview({
        cwd: repo,
        request: "review work whose cleanup fails",
        before: baseline,
        config,
        notify: notices.notify,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "worktree" },
      });
      // The verdict the caller was handed is untouched by cleanup.
      assert.equal(output.changed, true);
      assert.equal(output.result?.verdict, "pass", "the real reviewer's pass verdict survives cleanup");
      assert.equal(await exists(invocationPath), true, "the reviewer really ran");
      assert.equal(output.error, undefined, "cleanup never becomes an error field");
      assert.equal(output.reviewedBaseline?.kind, "checkpoint");
      assert.deepEqual(releaseWarnings(notices.messages), [], "a completed pass releases nothing inside runReview");
      assert.equal(releases(), 0, "runReview handed the after-checkpoint to the caller");

      // The caller's own cleanup is the same warning-only release: it never
      // throws at a caller that already holds a valid verdict.
      await output.releaseReviewedBaseline!();
      assert.equal(releases(), 1, "the caller's release was attempted once");
      const warnings = releaseWarnings(notices.messages);
      assert.equal(warnings.length, 1, `one prominent cleanup warning, got ${JSON.stringify(notices.messages)}`);
      assert.match(warnings[0]!, /releasing the ephemeral after-checkpoint failed \(raw_checkpoint_failed: /);
      assert.match(warnings[0]!, /owned release could not be confirmed/);
      assertNoRetentionClaim(warnings[0]!);
      assert.doesNotMatch(warnings[0]!, new RegExp(secret), "the bounded reason is redacted");
      assert.doesNotMatch(warnings[0]!, /refusing snapshot fallback/, "cleanup never claims an evidence-method decision");
      assert.ok(warnings[0]!.length < 700, `warning stays bounded, got ${warnings[0]!.length}`);

      // The unremovable record is genuinely retained, not reported as removed.
      assert.equal((await checkpointRefs(repo)).length, refsBefore.length + 1, "the release-uncertain after pin stays in place");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });

  test(`a no-review snapshot verdict survives an unconfirmed ephemeral release with fallback ${policy}`, async (t) => {
    const repo = await initRepo();
    const scope = testCheckpointScope(disposableAgentDir(), `no-review-${policy}`);
    const promptPath = join(repo, "prompt.md");
    const invocationPath = join(repo, "reviewer-invocations.log");
    const config = reviewerConfig(promptPath, invocationPath);
    try {
      const releases = mockUnconfirmedRelease(t, "owned release could not be confirmed");
      const baseline = await unifiedBaseline(repo, scope);
      const refsBefore = await checkpointRefs(repo);
      const notices = collector();
      const output = await runReview({
        cwd: repo,
        request: "review an unchanged workspace",
        before: baseline,
        config,
        notify: notices.notify,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "worktree" },
      });
      assert.equal(output.changed, false);
      assert.equal(output.noReviewReason, "no_initial_changes", "the no-review verdict survives cleanup");
      assert.equal(await exists(invocationPath), false, "no reviewer was launched");
      assert.equal(releases(), 1, "the run's own ephemeral release was attempted once");
      const warnings = releaseWarnings(notices.messages);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /releasing the ephemeral after-checkpoint failed/);
      const refsAfter = await checkpointRefs(repo);
      assert.equal(refsAfter.length, refsBefore.length + 1, "the retained record is not reported as removed");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });

  test(`a genuine comparison failure keeps its own error with fallback ${policy} and only warns about cleanup`, async (t) => {
    const repo = await initRepo();
    const scope = testCheckpointScope(disposableAgentDir(), `compare-${policy}`);
    const promptPath = join(repo, "prompt.md");
    const invocationPath = join(repo, "reviewer-invocations.log");
    const config = reviewerConfig(promptPath, invocationPath);
    try {
      const releases = mockUnconfirmedRelease(t, "owned release could not be confirmed");
      t.mock.method(checkpoints, "compareReviewCheckpoints", async () => ({
        status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected comparison failure",
      }));
      const baseline = await unifiedBaseline(repo, scope);
      const refsBefore = await checkpointRefs(repo);
      await writeFile(join(repo, "changed.txt"), "comparison failure change\n");
      const notices = collector();
      await assert.rejects(
        runReview({
          cwd: repo,
          request: "review work whose comparison fails",
          before: baseline,
          config,
          notify: notices.notify,
          evidencePolicy: { toolOnly: false, snapshotFailureFallback, scope: "worktree" },
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /comparing window failed \(raw_checkpoint_failed\): injected comparison failure/);
          assert.doesNotMatch(error.message, /owned release could not be confirmed/, "cleanup never joins the primary failure");
          assert.doesNotMatch(error.message, /additionally failed to release/, "cleanup never rewrites the primary failure");
          return true;
        },
      );
      assert.equal(releases(), 1, "the post-comparison cleanup still ran");
      const warnings = releaseWarnings(notices.messages);
      assert.equal(warnings.length, 1, "the cleanup problem is reported once, as a warning");
      assert.match(warnings[0]!, /owned release could not be confirmed/);
      assert.equal(await exists(invocationPath), false, "no reviewer ran for a failed comparison");
      const refsAfter = await checkpointRefs(repo);
      assert.equal(refsAfter.length, refsBefore.length + 1, "the unverifiable after-checkpoint pin is retained");
    } finally { await rm(repo, { recursive: true, force: true }); }
  });
}

test("a reviewer question's answer survives an unconfirmed ephemeral release", async (t) => {
  const repo = await initRepo();
  const scope = testCheckpointScope(disposableAgentDir(), "ask-release-warning");
  const promptPath = join(repo, "prompt.md");
  const invocationPath = join(repo, "reviewer-invocations.log");
  const config = reviewerConfig(promptPath, invocationPath);
  try {
    const releases = mockUnconfirmedRelease(t, "owned release could not be confirmed");
    const baseline = await unifiedBaseline(repo, scope);
    const refsBefore = await checkpointRefs(repo);
    await writeFile(join(repo, "changed.txt"), "question change\n");
    const notices = collector();
    const output = await runAskReviewer({
      cwd: repo,
      question: "is this okay?",
      request: "ask about the change",
      before: baseline,
      config,
      notify: notices.notify,
      checkpointScope: scope,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
    });
    assert.ok(output.result, "the reviewer answered despite the failed cleanup");
    assert.equal(output.result?.verdict, "pass");
    assert.equal(await exists(invocationPath), true);
    assert.equal(output.error, undefined, "cleanup never becomes an error field");
    assert.equal(releases(), 1, "a reviewer question never transfers ownership: it releases");
    const warnings = releaseWarnings(notices.messages);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /releasing the ephemeral after-checkpoint failed/);
    const refsAfter = await checkpointRefs(repo);
    assert.equal(refsAfter.length, refsBefore.length + 1, "the release-uncertain record stays for later cleanup");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("a paused exchange still completes when its ephemeral release cannot be confirmed", async (t) => {
  const repo = await initRepo();
  const scope = testCheckpointScope(disposableAgentDir(), "paused-release-warning");
  const config = reviewerConfig(join(repo, "prompt.md"), join(repo, "reviewer-invocations.log"));
  try {
    const releases = mockUnconfirmedRelease(t, "owned release could not be confirmed");
    const baseline = await unifiedBaseline(repo, scope);
    const state = createState();
    rememberUserRequest(state, "pause and settle");
    beginAgentRun(state);
    const window = state.reviewWindow!;
    setReviewWindowCheckpointBaseline(state, baseline);
    await writeFile(join(repo, "changed.txt"), "paused change\n");
    const notices = collector();
    await collectPausedReviewExchange({
      cwd: repo,
      checkpointScope: scope,
      config,
      window,
      notify: notices.notify,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
    });
    assert.equal(window.activeExchange, undefined, "the exchange completed");
    assert.deepEqual(window.exchanges.at(-1)!.workspaceChanges.map((change) => change.path), ["changed.txt"]);
    assert.equal(releases(), 1, "the paused path releases after its artifacts exist");
    const warnings = releaseWarnings(notices.messages);
    assert.equal(warnings.length, 1, "the completed exchange is not replaced by a cleanup failure");
    assert.match(warnings[0]!, /releasing the ephemeral after-checkpoint failed/);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("the legacy Git after-checkpoint is still released through the verified release", async () => {
  const repo = await initRepo();
  const config = reviewerConfig(join(repo, "prompt.md"), join(repo, "reviewer-invocations.log"));
  try {
    const armed = await armGitCheckpoint(repo, `legacy-release-${randomUUID()}`);
    assert.equal(armed.status, "ok", JSON.stringify(armed));
    if (armed.status !== "ok") throw new Error("legacy baseline arm failed");
    const before: GitCheckpointBaseline = {
      kind: "git", descriptor: armed.value.descriptor, cwd: repo, capturedAt: new Date().toISOString(),
    };
    const beforeRef = armed.value.descriptor.ref;
    await writeFile(join(repo, "changed.txt"), "legacy change\n");
    const notices = collector();
    // A real post-arm failure (invalid limit inside the delta builder): the
    // original error survives and the freshly armed after pin is reclaimed.
    await assert.rejects(
      runReview({
        cwd: repo,
        request: "legacy Git settle failure",
        before,
        config: { ...config, maxPatchBytes: Number.NaN },
        notify: notices.notify,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Invalid Git review limit: maxPatchBytes/);
        return true;
      },
    );
    assert.deepEqual(await checkpointRefs(repo), [beforeRef], "only the owned baseline pin remains");
    assert.deepEqual(releaseWarnings(notices.messages), [], "a successful verified release warns about nothing");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("a legacy Git after-checkpoint release failure warns and retains its pin", async (t) => {
  const repo = await initRepo();
  const config = reviewerConfig(join(repo, "prompt.md"), join(repo, "reviewer-invocations.log"));
  try {
    // Git clips a failing diagnostic with truncateDetail, so a PEM footer can
    // be lost before the warning formatter ever sees the text — and the shared
    // redactor cannot recognize the remaining key body without that footer.
    const body = "U1lOVEhFVElDLUtFWS1CT0RZ";
    const detail = truncateDetail([
      "owned legacy release could not be confirmed",
      "-----BEGIN PRIVATE KEY-----",
      ...Array<string>(20).fill(body),
      "-----END PRIVATE KEY-----",
    ].join("\n"));
    assert.ok(detail.includes(body) && detail.endsWith("…"), "Git really clipped this diagnostic mid-key");
    assert.doesNotMatch(detail, /END PRIVATE KEY/, "the closing footer was clipped away");
    let releases = 0;
    t.mock.method(checkpoints, "releaseReviewCheckpoint", async () => {
      releases += 1;
      return { status: "failed" as const, reason: "git_failed" as const, detail };
    });
    const armed = await armGitCheckpoint(repo, `legacy-release-fail-${randomUUID()}`);
    assert.equal(armed.status, "ok", JSON.stringify(armed));
    if (armed.status !== "ok") throw new Error("legacy baseline arm failed");
    const before: GitCheckpointBaseline = {
      kind: "git", descriptor: armed.value.descriptor, cwd: repo, capturedAt: new Date().toISOString(),
    };
    const beforeRef = armed.value.descriptor.ref;
    await writeFile(join(repo, "changed.txt"), "legacy change\n");
    const notices = collector();
    await assert.rejects(
      runReview({
        cwd: repo,
        request: "legacy Git settle failure with cleanup failure",
        before,
        config: { ...config, maxPatchBytes: Number.NaN },
        notify: notices.notify,
        evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Invalid Git review limit: maxPatchBytes/);
        assert.ok(!error.message.includes(body), "cleanup never joins the primary failure");
        return true;
      },
    );
    assert.equal(releases, 1, "the legacy path uses the shared release");
    const warnings = releaseWarnings(notices.messages);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /releasing the ephemeral Git after-checkpoint pin failed/);
    assert.match(warnings[0]!, /git_failed: diagnostic withheld after upstream truncation/);
    assert.ok(!warnings[0]!.includes(body), "partial key bytes are never displayed");
    assertNoRetentionClaim(warnings[0]!);
    assert.equal((await checkpointRefs(repo)).length, 2, "the unconfirmed pin is retained");
    assert.ok((await checkpointRefs(repo)).includes(beforeRef), "the owned baseline is untouched");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("a raw release that lost its record reports an unconfirmed release, never retention", async (t) => {
  // Raw (non-Git) checkpoints are the case where "the record was retained" would
  // be a lie: releaseReviewCheckpoint removes record.json BEFORE it attempts the
  // owned-directory removal, so a later directory error reports a failed release
  // whose record is already gone. The real deletion is performed here; only the
  // directory removal is made to fail.
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "prg-release-warning-raw-")));
  const scope = testCheckpointScope(disposableAgentDir(), "raw-record-gone");
  const config = reviewerConfig(join(workspace, "prompt.md"), join(workspace, "reviewer-invocations.log"));
  try {
    const captured = await captureReviewCheckpoint(workspace, `baseline-${randomUUID()}`, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    if (captured.status !== "ok") throw new Error("raw baseline capture failed");
    const baseline = await unifiedBaseline(workspace, scope);
    const baselineRecord = rawReviewCheckpointRecordPath(scope, workspace, baseline.descriptor as Extract<ReviewCheckpointDescriptor, { kind: "raw" }>);
    assert.equal(await exists(baselineRecord), true, "the owned baseline record exists");
    let afterRecord: string | undefined;
    t.mock.method(checkpoints, "releaseReviewCheckpoint", async (...args: Parameters<typeof checkpoints.releaseReviewCheckpoint>) => {
      const [root, descriptor] = args;
      const record = rawReviewCheckpointRecordPath(scope, root, descriptor as Extract<ReviewCheckpointDescriptor, { kind: "raw" }>);
      await rm(record, { force: true });
      afterRecord = record;
      return { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: `EACCES: permission denied, rmdir '${dirname(record)}'` };
    });
    const notices = collector();
    const output = await runReview({
      cwd: workspace,
      request: "review a raw workspace whose cleanup loses its record",
      before: baseline,
      config,
      checkpointScope: scope,
      notify: notices.notify,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
    });
    // The original outcome survives the failed cleanup.
    assert.equal(output.changed, false);
    assert.equal(output.noReviewReason, "no_initial_changes", "the no-review verdict survives cleanup");
    assert.equal(output.error, undefined, "cleanup never becomes a review error");
    const warnings = releaseWarnings(notices.messages);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /releasing the ephemeral after-checkpoint failed/);
    assert.match(warnings[0]!, /rmdir/);
    // And the warning does not claim the record survived, because it did not.
    assertNoRetentionClaim(warnings[0]!);
    assert.notEqual(afterRecord, undefined, "the release really ran");
    assert.equal(await exists(afterRecord!), false, "the record really is gone, so a retention claim would be false");
    assert.equal(await exists(dirname(afterRecord!)), true, "the owned directory is still there");
    assert.equal(await exists(baselineRecord), true, "the owned baseline record is untouched");
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("the release warning redacts a multiline PEM private key and stays one bounded line", () => {
  const body = "TFFGdmVyeV9zeW50aGV0aWNfa2V5X2JvZHlfbm90X3RvX2xlYWs=";
  const reason = new Error([
    "raw_checkpoint_failed: unable to release",
    "-----BEGIN RSA PRIVATE KEY-----",
    body,
    body,
    "-----END RSA PRIVATE KEY-----",
    "rmdir failed",
  ].join("\n"));
  const warning = ephemeralCheckpointReleaseWarning("releasing the ephemeral after-checkpoint", reason);
  assert.doesNotMatch(warning, /TFFGdmVyeV9zeW50aGV0aWNfa2V5X2JvZHlfbm90X3RvX2xlYWs=/, "no key body bytes leak");
  assert.doesNotMatch(warning, /BEGIN RSA PRIVATE KEY/, "the whole PEM block is redacted");
  assert.match(warning, /\[REDACTED\]/);
  assert.doesNotMatch(warning, /\n/, "the warning stays a single display line");
  assert.ok(warning.length < 700, `warning stays bounded, got ${warning.length}`);
  assertNoRetentionClaim(warning);
});
