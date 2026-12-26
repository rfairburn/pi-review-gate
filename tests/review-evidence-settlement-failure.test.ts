// #803: shared review settlement routes typed review-evidence failures to a
// truthful Tools only fallback (On) or an explicit unreviewed outcome (Off),
// through the actual direct settlement paths and a real reviewer child.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { constants, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import * as checkpoints from "../src/review-checkpoint";
import * as capture from "../src/capture";
import {
  captureReviewCheckpoint, loadReviewCheckpoint, rawReviewCheckpointRecordPath, releaseReviewCheckpoint,
  type ReviewCheckpointDescriptor, type ReviewCheckpointScope,
} from "../src/review-checkpoint";
import { collectPausedReviewExchange, runAskReviewer, runReview } from "../src/review";
import { compareGitCheckpoints, GitCheckpointError } from "../src/git-checkpoint";
import { SCRATCH_SUBDIR } from "../src/checkpoint/record";
import * as gitRunner from "../src/checkpoint/run-git";
import { ReviewEvidenceCaptureFailure, type ReviewEvidencePolicy } from "../src/review-evidence";
import { recordToolCallEvidence, recordToolResultEvidence } from "../src/evidence";
import { ReviewCaptureTimeoutError } from "../src/review-capture-deadline";
import { beginAgentRun, createState, recordReviewerFeedback, type ReviewBaseline, type ReviewWindow } from "../src/state";
import { fakeNeedsChangesConfig } from "./helpers";

const exec = promisify(execFile);

interface Fixture {
  base: string; root: string; agentDir: string; marker: string; prompt: string;
  scope: ReviewCheckpointScope;
  config: ReturnType<typeof fakeNeedsChangesConfig>;
  git: (...args: string[]) => Promise<void>;
  /** The same hermetic Git, fed raw bytes on stdin; returns its trimmed stdout. */
  gitInput: (input: Buffer, ...args: string[]) => string;
}

/**
 * Whether the temporary filesystem can hold a name that is not valid UTF-8.
 * APFS (macOS) refuses such a name with EILSEQ, so no file, directory, or
 * untracked entry with one can exist there. Probed once on the real filesystem
 * rather than assumed from the platform.
 */
const NON_UTF8_NAMES_STORABLE = ((): boolean => {
  // The raw-byte cases skip on Windows, which decodes paths to UTF-16 and
  // rejects the byte with EINVAL; probing there would only stop this file
  // from registering its other tests.
  if (process.platform === "win32") return false;
  const dir = mkdtempSync(join(tmpdir(), "prg-utf8-probe-"));
  const name = Buffer.concat([Buffer.from(join(dir, "x")), Buffer.from([0xff])]);
  try {
    writeFileSync(name, "");
    unlinkSync(name);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EILSEQ") return false;
    throw error;
  } finally {
    rmdirSync(dir);
  }
})();

/** One disposable fixture tree outside any repository, removed on every outcome. */
async function fixture(run: (f: Fixture) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-settle-failure-")));
  const root = join(base, "workspace");
  const agentDir = join(base, "agent");
  const home = join(base, "home");
  await mkdir(root); await mkdir(agentDir); await mkdir(home);
  const marker = join(base, "reviewer-invocations.log");
  const prompt = join(base, "reviewer-prompt.txt");
  const config = fakeNeedsChangesConfig({
    externalAgents: { fake: { adapter: "generic-cli", command: process.execPath, args: [], review: { timeoutMs: 15000, args: ["-e",
      `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(marker)},'1');let input='';process.stdin.on('data',(chunk)=>{input+=chunk;});process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(prompt)},input);process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:null,issue:'x',recommendation:'y'}]}));});`] } } },
  });
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CEILING_DIRECTORIES: base,
    GIT_AUTHOR_NAME: "Settle Test", GIT_AUTHOR_EMAIL: "settle@example.invalid", GIT_COMMITTER_NAME: "Settle Test", GIT_COMMITTER_EMAIL: "settle@example.invalid" };
  await writeFile(env.GIT_CONFIG_GLOBAL, "");
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const tempKeys = ["TMPDIR", "TEMP", "TMP"] as const;
  const previousTemp = tempKeys.map((key) => process.env[key]);
  // Raw baseline discovery must never adopt a repository above the fixture.
  process.env.GIT_CEILING_DIRECTORIES = base;
  let bodyError: unknown;
  try {
    // Window-owned review/question bundles must be removed with this fixture,
    // including when the suite runs without the scratch wrapper.
    for (const key of tempKeys) process.env[key] = base;
    await run({ base, root, agentDir, marker, prompt, config, scope: { agentDir, sessionId: "settle-failure-session" },
      git: async (...args) => { await exec("git", args, { cwd: root, env }); },
      gitInput: (input, ...args) => execFileSync("git", args, { cwd: root, env, input }).toString().trim() });
  } catch (error) {
    bodyError = error;
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    for (const [i, key] of tempKeys.entries()) {
      const previous = previousTemp[i];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  await chmod(join(root, "locked.txt"), 0o600).catch(() => undefined);
  await rm(base, { recursive: true, force: true });
  assert.equal(await lstat(base).then(() => true, () => false), false, `fixture root was not removed: ${base}`);
  if (bodyError !== undefined) throw bodyError;
}

async function reviewerRuns(f: Fixture): Promise<number> {
  return (await readFile(f.marker, "utf8").catch(() => "")).length;
}

async function rawBaseline(f: Fixture, id: string): Promise<Extract<ReviewBaseline, { kind: "checkpoint" }>> {
  const captured = await captureReviewCheckpoint(f.root, id, { scope: f.scope });
  assert.equal(captured.status, "ok", JSON.stringify(captured));
  if (captured.status !== "ok" || captured.value.kind !== "raw") throw new Error("expected a raw checkpoint");
  return { kind: "checkpoint", descriptor: captured.value, cwd: f.root, capturedAt: new Date().toISOString() };
}

/** Real owned-record damage: the stored digest no longer matches. */
async function damage(f: Fixture, descriptor: ReviewCheckpointDescriptor): Promise<void> {
  if (descriptor.kind !== "raw") throw new Error("expected raw");
  await appendFile(rawReviewCheckpointRecordPath(f.scope, f.root, descriptor), "x");
  assert.notEqual((await loadReviewCheckpoint(f.root, descriptor, { scope: f.scope })).status, "ok");
}

function windowWith(f: Fixture, baseline: ReviewBaseline, exchange: ReviewBaseline = baseline): ReviewWindow {
  const state = Object.assign(createState(), { checkpointScope: f.scope });
  beginAgentRun(state);
  const window = state.reviewWindow!;
  window.baseline = baseline;
  window.activeExchange!.baseline = exchange;
  return window;
}

async function storeFiles(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

const policy = (snapshotFailureFallback: boolean, scope: ReviewEvidencePolicy["scope"] = "worktree"): ReviewEvidencePolicy =>
  ({ toolOnly: false, snapshotFailureFallback, scope });

for (const fallback of [true, false]) {
  const mode = fallback ? "On" : "Off";

  for (const scenario of ["Git", "raw", "raw at after-capture", "raw with EMFILE"] as const) {
    test(`a denied ${scenario} record read remains unavailable evidence (fallback ${mode})`, async (t) => {
      await fixture(async (f) => {
        if (scenario === "Git") await gitFixture(f, { "index.ts": "before\n" });
        else await writeFile(join(f.root, "index.ts"), "before\n");
        const baseline = await (scenario === "Git" ? gitBaseline : rawBaseline)(f, "denied-record");
        const descriptor = baseline.descriptor;
        const window = windowWith(f, baseline);
        const refs = scenario === "Git" ? await pinRefs(f) : undefined;
        const open = fsp.open;
        let recordPath: string | undefined;
        let deny = scenario !== "raw at after-capture";
        if (!deny) {
          const capture = checkpoints.captureReviewAfterCheckpoint;
          t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof capture>) => {
            deny = true;
            return capture(...args);
          });
        }
        t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
          const path = String(args[0]);
          const isBeforeRecord = descriptor.kind === "git"
            ? path.endsWith(join(`arm-${descriptor.checkpoint.armId}`, "record.json"))
            : path === rawReviewCheckpointRecordPath(f.scope, f.root, descriptor);
          if (deny && isBeforeRecord) {
            recordPath = path;
            const code = scenario === "raw with EMFILE" ? "EMFILE" : "EACCES";
            throw Object.assign(new Error(`fixture could not open the checkpoint record: ${code}`), { code });
          }
          return open(...args);
        });
        await writeFile(join(f.root, "index.ts"), "after\n");
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, { operation: "baseline_verification", reason: "checkpoint_record_unreadable" }, 0);
        assert.ok(recordPath);
        assert.ok((await readFile(recordPath, "utf8")).length > 0, "the unreadable record was not removed");
        if (refs !== undefined) assert.equal(await pinRefs(f), refs);
        if (fallback) assert.equal(output.reviewedBaseline?.kind, "tool");
        else assert.equal(window.baseline, baseline);
      });
    });
  }

  for (const kind of ["raw", "git"] as const) {
    test(`${kind} baseline record swapped for a FIFO honors fallback ${mode}`, { skip: process.platform === "win32" }, async (t) => {
      await fixture(async (f) => {
        if (kind === "git") await gitFixture(f, { "index.ts": "before\n" });
        else await writeFile(join(f.root, "index.ts"), "before\n");
        const baseline = await (kind === "git" ? gitBaseline : rawBaseline)(f, "record-fifo-race");
        const descriptor = baseline.descriptor;
        const window = windowWith(f, baseline);
        const recordPath = descriptor.kind === "git"
          ? join(descriptor.checkpoint.gitDir, SCRATCH_SUBDIR, descriptor.checkpoint.windowId, `arm-${descriptor.checkpoint.armId}`, "record.json")
          : rawReviewCheckpointRecordPath(f.scope, f.root, descriptor);
        const savedPath = join(f.base, "original-record.json");
        const original = await readFile(recordPath);
        const refs = kind === "git" ? await pinRefs(f) : undefined;
        const realOpen = fsp.open;
        let swapped = false;
        t.mock.method(fsp, "open", async (...args: Parameters<typeof realOpen>) => {
          if (!swapped && String(args[0]) === recordPath) {
            // Do not call the real open with a FIFO and blocking flags.
            assert.equal(typeof args[1], "number");
            assert.ok((Number(args[1]) & constants.O_NONBLOCK) !== 0);
            await rename(recordPath, savedPath);
            await exec("mkfifo", [recordPath]);
            swapped = true;
          }
          return realOpen(...args);
        });
        await writeFile(join(f.root, "index.ts"), "after\n");
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        assert.ok(swapped, "the record actually changed between stat and open");
        await assertSettled(f, fallback, output, notices, {
          operation: "baseline_verification", reason: kind === "git" ? "malformed_record" : "raw_checkpoint_failed",
        }, 0);
        assert.ok((await lstat(recordPath)).isFIFO(), "the refused replacement was not removed");
        assert.deepEqual(await readFile(savedPath), original, "the displaced original record is untouched");
        if (refs !== undefined) assert.equal(await pinRefs(f), refs);
        if (fallback) assert.equal(output.reviewedBaseline?.kind, "tool");
        else assert.equal(window.baseline, baseline);
      });
    });
  }

  test(`raw damaged baseline: fallback ${mode} settles typed, never trusts the descriptor, and keeps history`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "damaged-raw");
      const window = windowWith(f, baseline);
      const exchange = window.activeExchange!;
      await writeFile(join(f.root, "index.ts"), "after\n");
      await damage(f, baseline.descriptor);
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "change index", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
      assert.doesNotMatch(`${output.evidenceCoverageNotice}\n${notices.join("\n")}`, new RegExp(f.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        "no path or raw detail is disclosed");
      if (fallback) {
        assert.equal(output.evidenceMethod, "tool-only-fallback");
        assert.equal(output.result?.verdict, "needs_changes");
        assert.equal(await reviewerRuns(f), 1);
        // No observations were collected: the notice says so instead of implying no effects.
        assert.match(output.evidenceCoverageNotice ?? "", /no snapshot coverage is available.*No structured tool observations were collected/s);
        assert.equal(output.reviewedBaseline?.kind, "tool", "the damaged checkpoint is never a reviewed response basis");
        const prompt = await readFile(f.prompt, "utf8");
        assert.match(prompt, /\(workspace changes not assessed; snapshot evidence unavailable\)/);
        assert.doesNotMatch(prompt, /no submitted workspace changes detected|no net submitted workspace changes/);
        // The immutable exchange artifact carries the same truth into later bundles.
        assert.ok(window.bundleDir);
        try {
          assert.equal(await readFile(join(window.bundleDir, "exchanges", "0001", "submitted.patch"), "utf8"),
            "(workspace changes not assessed; snapshot evidence unavailable)");
        } finally { await rm(window.bundleDir, { recursive: true, force: true }); }
        assert.ok(window.baseline?.kind === "tool" && window.baseline.fallback, "a disclosed fallback tool basis, never a new snapshot");
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(output.changed, true);
        assert.equal(output.result, undefined);
        assert.equal(await reviewerRuns(f), 0, "Off runs no reviewer");
        assert.match(notices.join("\n"), /^WARNING: Review disabled: review snapshot evidence was unavailable \(baseline_verification: raw_checkpoint_failed\)/m);
        assert.equal(output.evidenceCoverageNotice, notices.at(-1));
        assert.equal(window.baseline, baseline, "the obligation keeps its own basis");
        assert.equal(window.activeExchange, exchange, "the exchange is neither completed nor reset");
        assert.equal(window.reviewHistory.length, 0, "no result is invented");
        assert.equal(window.bundleDir, undefined);
      }
    });
  });

  test(`raw settlement capture failure: fallback ${mode} keeps the verified basis and releases nothing it did not capture`, { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "capture-raw");
      const window = windowWith(f, baseline);
      const stored = await storeFiles(f.agentDir);
      await writeFile(join(f.root, "locked.txt"), "unreadable\n");
      await chmod(join(f.root, "locked.txt"), 0o000);
      const output = await runReview({ cwd: f.root, request: "add locked", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      assert.deepEqual(output.evidenceFailure, { operation: "settlement_capture", reason: "raw_checkpoint_failed" });
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint record is left behind");
      assert.equal((await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope })).status, "ok");
      if (fallback) {
        assert.equal(output.evidenceMethod, "tool-only-fallback");
        assert.equal(window.baseline, baseline, "a verified historical basis is preserved, not re-baselined");
        assert.equal(output.reviewedBaseline, baseline);
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(await reviewerRuns(f), 0);
      }
    });
  });

  test(`raw baseline after git init: valid raw comparison binds the after-capture API; a Git exchange is a typed incompatibility (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-to-git");
      await f.git("init", "-q");
      await f.git("add", "index.ts");
      await f.git("commit", "-q", "-m", "owned fixture commit");
      await writeFile(join(f.root, "index.ts"), "after git init\n");
      // A valid raw-to-Git window comparison stays raw-to-raw (#758).
      const valid = await runReview({ cwd: f.root, request: "edit after git init", before: baseline, config: f.config,
        window: windowWith(f, baseline), checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      assert.equal(valid.evidenceMethod, "snapshot");
      assert.equal(valid.evidenceFailure, undefined);
      assert.deepEqual(valid.changes.map((change) => change.path), ["index.ts"]);
      assert.ok(valid.reviewedBaseline?.kind === "checkpoint" && valid.reviewedBaseline.descriptor.kind === "raw");
      if (valid.reviewedBaseline?.kind === "checkpoint") {
        assert.equal((await releaseReviewCheckpoint(f.root, valid.reviewedBaseline.descriptor, { scope: f.scope })).status, "ok");
      }
      // A Git-format exchange baseline against the raw after-state is refused as
      // incompatible: no delta is trusted and the after-checkpoint is released.
      const git = await captureReviewCheckpoint(f.root, "git-exchange", { scope: f.scope });
      assert.ok(git.status === "ok" && git.value.kind === "git", JSON.stringify(git));
      if (git.status !== "ok") return;
      const exchange: ReviewBaseline = { kind: "checkpoint", descriptor: git.value, cwd: f.root, capturedAt: new Date().toISOString() };
      const window = windowWith(f, baseline, exchange);
      const stored = await storeFiles(f.agentDir);
      const runsBefore = await reviewerRuns(f);
      const mixed = await runReview({ cwd: f.root, request: "mixed formats", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      assert.deepEqual(mixed.evidenceFailure, { operation: "exchange_comparison", reason: "incompatible_checkpoint_formats" });
      assert.deepEqual(await storeFiles(f.agentDir), stored, "the raw after-checkpoint is released");
      assert.equal(await reviewerRuns(f), runsBefore + (fallback ? 1 : 0));
      assert.equal(fallback ? mixed.evidenceMethod : mixed.noReviewReason, fallback ? "tool-only-fallback" : "snapshot_evidence_unavailable");
      assert.equal(window.baseline, baseline);
      assert.equal((await releaseReviewCheckpoint(f.root, git.value, { scope: f.scope })).status, "ok");
    });
  });


  test(`ambiguous checkpoint outcomes keep their diagnostic and launch no reviewer (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "ambiguous-raw");
      await writeFile(join(f.root, "index.ts"), "after\n");
      // An unmarked capture failure can stand for publication or cleanup.
      const capture = t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async () =>
        ({ status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "record publication failed" }));
      const window = windowWith(f, baseline);
      await assert.rejects(runReview({ cwd: f.root, request: "ambiguous capture", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /capturing after-checkpoint failed \(raw_checkpoint_failed\): record publication failed/);
      capture.mock.restore();
      // The same Git audit reason can be returned after allocation. A bare
      // reason does not prove this was the initial, read-only refusal.
      const audit = t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async () =>
        ({ status: "unsupported" as const, reason: "assume_unchanged_entry" as const, detail: "audit after allocation" }));
      await assert.rejects(runReview({ cwd: f.root, request: "ambiguous audit", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /capturing after-checkpoint failed \(assume_unchanged_entry\): audit after allocation/);
      audit.mock.restore();
      // `git_failed` from a frozen comparison can be an owned scratch-cleanup failure.
      const stored = await storeFiles(f.agentDir);
      t.mock.method(checkpoints, "compareReviewCheckpoints", async () =>
        ({ status: "failed" as const, reason: "git_failed" as const, detail: "scratch index removal failed" }));
      await assert.rejects(runReview({ cwd: f.root, request: "ambiguous compare", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /comparing window failed \(git_failed\): scratch index removal failed/);
      assert.deepEqual(await storeFiles(f.agentDir), stored, "the captured after-checkpoint is still released");
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline);
      assert.equal(window.reviewHistory.length, 0);
    });
  });

  test(`a before record damaged after capture is never reused as the response basis (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "late-damage");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const output = await runReview({ cwd: f.root, request: "late damage", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), onCheckpointComparison: () => damage(f, baseline.descriptor) });
      if (fallback) {
        // The comparison failed; re-verification then proves the basis damaged.
        assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
        assert.equal(output.reviewedBaseline?.kind, "tool");
        assert.notEqual(window.baseline, baseline);
        assert.equal(await reviewerRuns(f), 1);
      } else {
        assert.deepEqual(output.evidenceFailure, { operation: "window_comparison", reason: "raw_checkpoint_failed" });
        assert.equal(output.reviewedBaseline, undefined);
        assert.equal(await reviewerRuns(f), 0);
      }
    });
  });


  test(`explicit frozen-comparison refusals settle typed (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "comparison-refusal");
      await writeFile(join(f.root, "index.ts"), "after\n");
      for (const reason of ["untracked_too_large", "patch_apply_failed"] as const) {
        const stored = await storeFiles(f.agentDir);
        const compare = t.mock.method(checkpoints, "compareReviewCheckpoints", async () =>
          ({ status: "failed" as const, reason, detail: "frozen comparison refused" }));
        const window = windowWith(f, baseline);
        const runsBefore = await reviewerRuns(f);
        const output = await runReview({ cwd: f.root, request: reason, before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback) });
        compare.mock.restore();
        assert.deepEqual(output.evidenceFailure, { operation: "window_comparison", reason });
        assert.equal(fallback ? output.evidenceMethod : output.noReviewReason, fallback ? "tool-only-fallback" : "snapshot_evidence_unavailable");
        assert.equal(await reviewerRuns(f), runsBefore + (fallback ? 1 : 0));
        assert.equal(window.baseline, baseline, "a verified basis is kept");
        assert.deepEqual(await storeFiles(f.agentDir), stored, "the after-checkpoint is released");
        if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
      }
    });
  });

  test(`paused legacy snapshot acquisition failure uses the shared disposition (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const snapshot = await capture.createWorkspaceSnapshot(f.root, { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes });
      const baseline: ReviewBaseline = { kind: "snapshot", snapshot };
      const window = windowWith(f, baseline);
      const exchange = window.activeExchange!;
      // A real typed acquisition boundary: the snapshot helper fails inside it.
      t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("injected snapshot acquisition failure"); });
      const paused = await collectPausedReviewExchange({ cwd: f.root, config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      if (fallback) {
        assert.equal(paused, undefined);
        assert.equal(window.activeExchange, undefined, "On completes the exchange under disclosed Tools only");
        assert.equal(window.baseline, baseline, "the cumulative basis is not replaced");
        assert.equal(window.exchanges.at(-1)?.workspacePatch, "(workspace changes not assessed; snapshot evidence unavailable)");
      } else {
        assert.deepEqual(paused && "evidenceFailure" in paused ? paused.evidenceFailure : paused, { operation: "settlement_capture", reason: "snapshot_acquisition_failed" });
        assert.equal(window.activeExchange, exchange, "Off leaves the exchange active");
        assert.equal(window.baseline, baseline);
      }
      assert.equal(await reviewerRuns(f), 0, "a paused exchange never launches a reviewer");
    });
  });


  test(`unsafe raw owner storage keeps its ownership diagnostic and launches no reviewer (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "unsafe-owner");
      if (baseline.descriptor.kind !== "raw") throw new Error("expected raw");
      // Replace the owned generation directory with a regular file.
      const owner = dirname(rawReviewCheckpointRecordPath(f.scope, f.root, baseline.descriptor));
      await rm(owner, { recursive: true, force: true });
      await writeFile(owner, "not an owner directory\n");
      const window = windowWith(f, baseline);
      await assert.rejects(runReview({ cwd: f.root, request: "unsafe owner", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /verifying baseline failed \(raw_checkpoint_failed\): unsafe owner directory/);
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline, "an ownership failure never replaces the basis");
      assert.equal(window.reviewHistory.length, 0);
    });
  });

  test(`raw damage found by the real after-capture reload settles as baseline verification (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "after-capture-damage");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const real = checkpoints.captureReviewAfterCheckpoint;
      // The initial verification already succeeded; damage lands immediately
      // before the real after-capture API re-proves the before record.
      t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof real>) => {
        await damage(f, baseline.descriptor);
        return real(...args);
      });
      const stored = await storeFiles(f.agentDir);
      const output = await runReview({ cwd: f.root, request: "after-capture damage", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint was published");
      if (fallback) {
        assert.equal(output.reviewedBaseline?.kind, "tool", "the damaged record is never the response basis");
        assert.equal(await reviewerRuns(f), 1);
        if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(await reviewerRuns(f), 0);
        assert.equal(window.baseline, baseline);
      }
    });
  });

  test(`a legacy acquisition error racing cancellation keeps its diagnostic; only an abort-classified error cancels (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const snapshot = await capture.createWorkspaceSnapshot(f.root, { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes });
      const baseline: ReviewBaseline = { kind: "snapshot", snapshot };
      for (const abortClassified of [false, true]) {
        const controller = new AbortController();
        const helper = t.mock.method(capture, "createWorkspaceSnapshot", async () => {
          controller.abort("escape");
          throw abortClassified ? Object.assign(new Error("snapshot capture aborted"), { name: "AbortError" }) : new Error("distinct acquisition failure");
        });
        const window = windowWith(f, baseline);
        const run = runReview({ cwd: f.root, request: "raced acquisition", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), signal: controller.signal });
        if (abortClassified) assert.equal((await run).result?.error, "aborted", "a proven cancellation stays a cancellation");
        else await assert.rejects(run, /distinct acquisition failure/);
        helper.mock.restore();
        assert.equal(window.baseline, baseline);
      }
      assert.equal(await reviewerRuns(f), 0);
    });
  });

  test(`damaged baseline plus acquisition handoff: fallback ${mode} never trusts the damaged basis`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const intact = await rawBaseline(f, "handoff-intact");
      const handoff = await runReview({ cwd: f.root, request: "handoff", before: intact, config: f.config, window: windowWith(f, intact),
        checkpointScope: f.scope, evidencePolicy: policy(fallback), evidenceCaptureFailure: new ReviewEvidenceCaptureFailure("upstream acquisition failed") });
      assert.deepEqual(handoff.evidenceFailure, { operation: "evidence_acquisition", reason: "acquisition_failed" });
      if (fallback) assert.equal(handoff.reviewedBaseline, intact, "a verified basis survives an upstream acquisition failure");
      const damaged = await rawBaseline(f, "handoff-damaged");
      await damage(f, damaged.descriptor);
      const window = windowWith(f, damaged);
      const output = await runReview({ cwd: f.root, request: "handoff damaged", before: damaged, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), evidenceCaptureFailure: new ReviewEvidenceCaptureFailure("upstream acquisition failed") });
      if (fallback) {
        assert.deepEqual(output.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
        assert.equal(output.reviewedBaseline?.kind, "tool");
        assert.notEqual(window.baseline, damaged);
      } else {
        assert.deepEqual(output.evidenceFailure, { operation: "evidence_acquisition", reason: "acquisition_failed" });
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(window.baseline, damaged);
        assert.equal(await reviewerRuns(f), 0);
      }
    });
  });

  test(`proven cancellation during baseline verification stays a cancellation with no fallback reviewer (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "cancel-raw");
      await damage(f, baseline.descriptor);
      const window = windowWith(f, baseline);
      const controller = new AbortController();
      const output = await runReview({ cwd: f.root, request: "cancel", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), signal: controller.signal,
        onBaselineVerification: () => { controller.abort("escape"); } });
      assert.equal(output.result?.error, "aborted");
      assert.equal(output.evidenceFailure, undefined);
      assert.equal(output.noReviewReason, undefined);
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline, "cancellation never re-baselines");
    });
  });

  test(`paused exchange and reviewer question return typed outcomes for damaged evidence (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "paused-raw");
      await damage(f, baseline.descriptor);
      const window = windowWith(f, baseline);
      const exchange = window.activeExchange!;
      const paused = await collectPausedReviewExchange({ cwd: f.root, config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      if (fallback) {
        assert.equal(paused, undefined);
        assert.equal(window.activeExchange, undefined, "On completes the exchange under Tools only");
        assert.equal(window.baseline, baseline, "a paused fallback never moves the cumulative window boundary");
      } else {
        assert.deepEqual(paused && "evidenceFailure" in paused ? paused.evidenceFailure : paused, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
        assert.equal(window.activeExchange, exchange, "Off records no unchanged exchange");
      }
      // A reviewer question over its own window with the same damaged basis.
      const answer = await runAskReviewer({ cwd: f.root, question: "is this safe?", request: "question", before: baseline, config: f.config,
        window: windowWith(f, baseline), checkpointScope: f.scope, evidencePolicy: policy(fallback) });
      if (fallback) {
        assert.equal(answer.evidenceMethod, "tool-only-fallback");
        assert.deepEqual(answer.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" },
          "a fresh failure is distinguishable from a latched session without parsing text");
        assert.ok(answer.result);
        const prompt = await readFile(f.prompt, "utf8");
        assert.match(prompt, /\(workspace changes not assessed; snapshot evidence unavailable\)/);
        assert.doesNotMatch(prompt, /no file changes detected/, "no empty delta is claimed without a comparison");
      } else {
        assert.equal(answer.noReviewReason, "snapshot_evidence_unavailable");
        assert.deepEqual(answer.evidenceFailure, { operation: "baseline_verification", reason: "raw_checkpoint_failed" });
        assert.equal(answer.result, undefined);
        assert.equal(await reviewerRuns(f), 0);
      }
    });
  });

  test(`an unrepresentable tracked Git symlink target settles typed and is never trusted (fallback ${mode})`, { skip: process.platform === "win32" }, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      await symlink("target-a", join(f.root, "odd-pointer"));
      await f.git("init", "-q");
      await f.git("add", "index.ts", "odd-pointer");
      await f.git("commit", "-q", "-m", "owned fixture commit");
      const captured = await captureReviewCheckpoint(f.root, "git-symlink", { scope: f.scope });
      assert.ok(captured.status === "ok" && captured.value.kind === "git", JSON.stringify(captured));
      if (captured.status !== "ok") return;
      const baseline: Extract<ReviewBaseline, { kind: "checkpoint" }> = { kind: "checkpoint", descriptor: captured.value, cwd: f.root, capturedAt: new Date().toISOString() };
      // The changed target bytes are not UTF-8, so the frozen pair cannot be represented.
      await unlink(join(f.root, "odd-pointer"));
      await symlink(Buffer.from([0x74, 0xff, 0xfe, 0x2d, 0x62]), join(f.root, "odd-pointer"));
      const window = windowWith(f, baseline);
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "symlink", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      assert.deepEqual(output.evidenceFailure, { operation: "window_comparison", reason: "tracked_symlink_target_unrepresentable" });
      assert.deepEqual(output.changes, [], "the failed comparison is never trusted");
      assert.doesNotMatch(notices.join("\n"), /odd-pointer/, "the refused path is not exposed in the notice");
      assert.equal(window.baseline, baseline, "the verified Git basis is kept");
      if (fallback) {
        assert.equal(output.evidenceMethod, "tool-only-fallback");
        assert.equal(await reviewerRuns(f), 1);
        assert.match(await readFile(f.prompt, "utf8"), /\(workspace changes not assessed; snapshot evidence unavailable\)/);
      } else {
        assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
        assert.equal(output.result, undefined);
        assert.equal(await reviewerRuns(f), 0);
      }
      assert.equal((await releaseReviewCheckpoint(f.root, captured.value, { scope: f.scope })).status, "ok");
    });
  });
}

test("Primary On fallback: a failure alone starts no review; a caller-proven writer allows a context-only initial review", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    for (const [qualifyingToolActivity, mutationAttempt] of [[false, false], [true, false], [false, true]] as const) {
      const baseline = await rawBaseline(f, `primary-${qualifyingToolActivity}-${mutationAttempt}`);
      await damage(f, baseline.descriptor);
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "native turn", before: baseline, config: f.config, window: windowWith(f, baseline),
        checkpointScope: f.scope, evidencePolicy: policy(true, "primary"), requireNewToolActivity: true, qualifyingToolActivity,
        nativeToolEvidence: { mutationAttempt, qualifyingObservation: false },
        notify: (message) => { notices.push(message); } });
      assert.equal(output.evidenceMethod, "tool-only-fallback");
      assert.match(notices.join("\n"), /snapshot-failure fallback.*\(baseline_verification: raw_checkpoint_failed\)/s);
      assert.doesNotMatch(notices.join("\n"), /could not be captured/, "the warning names the failed operation");
      if (mutationAttempt) {
        assert.equal(output.result?.verdict, "needs_changes", "the caller's proven writer fact admits the initial review");
        assert.match(output.evidenceCoverageNotice ?? "", /No structured tool observations/);
      } else {
        assert.equal(output.changed, false);
        assert.equal(output.noReviewReason, "no_initial_changes", "an evidence failure is not reviewable activity");
      }
    }
    assert.equal(await reviewerRuns(f), 1);
  });
});

test("paused fallback with distinct window and exchange baselines keeps the cumulative window baseline", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const windowBaseline = await rawBaseline(f, "paused-window");
    await writeFile(join(f.root, "index.ts"), "earlier reviewed work\n");
    const exchangeBaseline = await rawBaseline(f, "paused-exchange");
    const window = windowWith(f, windowBaseline, exchangeBaseline);
    await writeFile(join(f.root, "locked.txt"), "unreadable\n");
    await chmod(join(f.root, "locked.txt"), 0o000);
    const paused = await collectPausedReviewExchange({ cwd: f.root, config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(true) });
    assert.equal(paused, undefined);
    assert.equal(window.activeExchange, undefined, "the paused exchange completes with retained tool evidence");
    assert.equal(window.baseline, windowBaseline, "the cumulative boundary is not moved to the exchange basis");
    assert.equal((await loadReviewCheckpoint(f.root, windowBaseline.descriptor, { scope: f.scope })).status, "ok");
  });
});

test("a later session-latched Tools only turn with bare tool activity still needs reviewable evidence", async () => {
  await fixture(async (f) => {
    const basis: ReviewBaseline = { kind: "tool", cwd: f.root, capturedAt: new Date().toISOString(), fallback: true };
    const output = await runReview({ cwd: f.root, request: "latched native turn", before: basis, config: f.config, window: windowWith(f, basis),
      checkpointScope: f.scope, evidencePolicy: { toolOnly: true, snapshotFailureFallback: true, scope: "primary", sessionFallback: true },
      requireNewToolActivity: true, qualifyingToolActivity: true });
    assert.equal(output.evidenceFailure, undefined, "no evidence failure occurred in this assessment");
    assert.equal(output.changed, false);
    assert.equal(output.noReviewReason, "no_initial_changes");
    assert.equal(await reviewerRuns(f), 0);
  });
});

test("a successful paused legacy snapshot settlement records its real delta", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const snapshot = await capture.createWorkspaceSnapshot(f.root, { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes });
    const baseline: ReviewBaseline = { kind: "snapshot", snapshot };
    const window = windowWith(f, baseline);
    await writeFile(join(f.root, "index.ts"), "after pause\n");
    assert.equal(await collectPausedReviewExchange({ cwd: f.root, config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(true) }), undefined);
    const completed = window.exchanges.at(-1)!;
    assert.deepEqual(completed.workspaceChanges.map((change) => change.path), ["index.ts"]);
    assert.match(completed.workspacePatch, /\+after pause/);
    assert.equal(window.baseline, baseline);
  });
});

test("a cancellation at the Primary fallback warning commits no fallback basis and no session latch", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const baseline = await rawBaseline(f, "warning-cancel");
    await damage(f, baseline.descriptor);
    const window = windowWith(f, baseline);
    const session: { primarySnapshotFallback?: boolean } = {};
    const controller = new AbortController();
    const output = await runReview({ cwd: f.root, request: "cancel at warning", before: baseline, config: f.config, window,
      checkpointScope: f.scope, evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary", session },
      signal: controller.signal, notify: () => { controller.abort("escape"); } });
    assert.equal(output.result?.error, "aborted");
    assert.equal(window.baseline, baseline, "the window basis is not replaced");
    assert.equal(window.activeExchange?.baseline, baseline, "the exchange basis is not replaced");
    assert.equal(session.primarySnapshotFallback, undefined, "Tools only is not latched for the session");
    assert.equal(await reviewerRuns(f), 0);
  });
});

const primaryOn = (session?: { primarySnapshotFallback?: boolean }): ReviewEvidencePolicy =>
  ({ toolOnly: false, snapshotFailureFallback: true, scope: "primary", ...(session ? { session } : {}) });

test("an explicit initial Primary fallback assessment runs without observations and names the failed operation", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const baseline = await rawBaseline(f, "explicit-initial");
    await damage(f, baseline.descriptor);
    const notices: string[] = [];
    const window = windowWith(f, baseline);
    const output = await runReview({ cwd: f.root, request: "/review-now", before: baseline, config: f.config, window,
      checkpointScope: f.scope, evidencePolicy: primaryOn({}), notify: (message) => { notices.push(message); } });
    assert.notEqual(output.noReviewReason, "no_initial_changes");
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(await reviewerRuns(f), 1);
    assert.match(notices.join("\n"), /Review snapshot evidence was unavailable \(baseline_verification: raw_checkpoint_failed\)/);
    assert.doesNotMatch(notices.join("\n"), /could not be captured/);
    if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
    // A later explicit turn that is merely session-latched carries no failure.
    const latched: ReviewBaseline = { kind: "tool", cwd: f.root, capturedAt: new Date().toISOString(), fallback: true };
    const later = await runReview({ cwd: f.root, request: "/review-now", before: latched, config: f.config, window: windowWith(f, latched),
      checkpointScope: f.scope, evidencePolicy: { toolOnly: true, snapshotFailureFallback: true, scope: "primary", sessionFallback: true } });
    assert.equal(later.noReviewReason, "no_initial_changes");
    assert.equal(await reviewerRuns(f), 1);
  });
});

test("automatic fallback requires independent mutation evidence and discloses absent observations", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const automatic = { requireNewToolActivity: true as const, checkpointScope: f.scope, config: f.config, cwd: f.root, request: "automatic" };
    // A capture failure is not a mutation.
    const plain = await rawBaseline(f, "opt-in-absent");
    await damage(f, plain.descriptor);
    const without = await runReview({ ...automatic, before: plain, window: windowWith(f, plain), evidencePolicy: primaryOn() });
    assert.equal(without.noReviewReason, "no_initial_changes");
    assert.equal(await reviewerRuns(f), 0);
    // The same failure can use independently established work without event details.
    const opted = await rawBaseline(f, "opt-in-present");
    await damage(f, opted.descriptor);
    const optedWindow = windowWith(f, opted);
    optedWindow.activeExchange!.landedWork = true;
    const admitted = await runReview({ ...automatic, before: opted, window: optedWindow, evidencePolicy: primaryOn() });
    assert.match(admitted.evidenceCoverageNotice ?? "", /No structured tool observations/);
    assert.equal(admitted.evidenceMethod, "tool-only-fallback");
    assert.equal(admitted.result?.verdict, "needs_changes");
    assert.equal(await reviewerRuns(f), 1);
    if (optedWindow.bundleDir) await rm(optedWindow.bundleDir, { recursive: true, force: true });
    // Ineligible: a later session-latched turn with no failure in this assessment.
    const latched: ReviewBaseline = { kind: "tool", cwd: f.root, capturedAt: new Date().toISOString(), fallback: true };
    const latchedRun = await runReview({ ...automatic, before: latched, window: windowWith(f, latched),
      evidencePolicy: { toolOnly: true, snapshotFailureFallback: true, scope: "primary", sessionFallback: true } });
    assert.equal(latchedRun.changed, false);
    // Ineligible: an ordinary successful snapshot with no changes.
    const intact = await rawBaseline(f, "opt-in-snapshot");
    const snapshotRun = await runReview({ ...automatic, before: intact, window: windowWith(f, intact), evidencePolicy: primaryOn() });
    assert.equal(snapshotRun.evidenceMethod, "snapshot");
    assert.equal(snapshotRun.noReviewReason, "no_initial_changes");
    // Ineligible: not the window's first assessment.
    const laterBase = await rawBaseline(f, "opt-in-later");
    await damage(f, laterBase.descriptor);
    const state = Object.assign(createState(), { checkpointScope: f.scope });
    beginAgentRun(state);
    const laterWindow = state.reviewWindow!;
    laterWindow.baseline = laterBase;
    laterWindow.activeExchange!.baseline = laterBase;
    recordReviewerFeedback(state, { result: { reviewerId: "gate", verdict: "pass", summary: "earlier pass", findings: [] },
      source: "automatic", disposition: "sent_for_observation", reviewSequence: 1 });
    const laterRun = await runReview({ ...automatic, before: laterBase, window: laterWindow, evidencePolicy: primaryOn() });
    assert.equal(laterRun.changed, false);
    assert.equal(laterRun.result, undefined);
    assert.equal(await reviewerRuns(f), 1, "no ineligible run launched a reviewer");
  });
});

test("a trusted preparedSnapshots.changes handoff is reused as the window comparison", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "same\n");
    const options = { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes };
    const before = await capture.createWorkspaceSnapshot(f.root, options);
    const after = await capture.createWorkspaceSnapshot(f.root, options);
    // Identical snapshots compare to nothing; the handed-off comparison wins.
    const changes = [{ path: "index.ts", status: "modified" as const, binary: false, oversized: false, oldContent: "attributed before\n", newContent: "attributed after\n" }];
    const output = await runReview({ cwd: f.root, request: "prepared", before, config: f.config, evidencePolicy: policy(true),
      preparedSnapshots: { before, after, changes } });
    assert.equal(output.evidenceMethod, "snapshot");
    assert.deepEqual(output.changes.map((change) => change.path), ["index.ts"]);
    assert.match(await readFile(f.prompt, "utf8"), /\+attributed after/);
  });
});

test("a stalled native fallback re-verification settles on abort without a reviewer or a re-baseline", async (t) => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const baseline = await rawBaseline(f, "native-reverify");
    await writeFile(join(f.root, "index.ts"), "after\n");
    const window = windowWith(f, baseline);
    let captured = false;
    t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async () => {
      captured = true;
      return { status: "failed" as const, reason: "patch_too_large" as const, detail: "capture budget exceeded", evidenceCaptureFailure: true as const };
    });
    // Stall only the fallback's re-read of the verified basis.
    const real = checkpoints.loadReviewCheckpoint;
    let entered!: () => void;
    const reReadEntered = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reReads = 0;
    t.mock.method(checkpoints, "loadReviewCheckpoint", async (...args: Parameters<typeof real>) => {
      if (captured) { reReads += 1; entered(); await released; }
      return real(...args);
    });
    const controller = new AbortController();
    const detached: Promise<void>[] = [];
    try {
      const run = runReview({ cwd: f.root, request: "native", before: baseline, config: f.config, window, checkpointScope: f.scope,
        evidencePolicy: policy(true), signal: controller.signal, onDetachedCheckpointSettlement: (cleanup) => { detached.push(cleanup); } });
      await reReadEntered;
      controller.abort("deadline");
      let timer: NodeJS.Timeout | undefined;
      const output = await Promise.race([run, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("abort did not settle the stalled fallback re-verification")), 5000);
      })]).finally(() => clearTimeout(timer));
      assert.equal(output.result?.error, "aborted");
      assert.equal(output.evidenceFailure, undefined);
      assert.equal(reReads, 1, "the re-read is still pending when the run settles");
      assert.equal(detached.length, 1, "the stalled read is handed to the owner");
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline, "no fallback basis is committed");
    } finally {
      release();
      await Promise.all(detached);
    }
  });
});

// ── #803 follow-through: remaining capture/verification failure classes ─────
// Each class below is produced by the real capture/comparison/verification
// operation (a real filesystem race, refusal, or record change) and settles
// through the same shared fallback (On) or warned unreviewed outcome (Off).
// The negative cases keep ownership, cleanup, and cancellation outcomes as
// their own diagnostics.

const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
const POSIX_PERMISSIONS = process.platform === "win32" || process.getuid?.() === 0;

/** Mutate `target` immediately before its first capture open: a real race. */
function raceOnOpen(t: { mock: { method: typeof import("node:test").mock.method } }, target: string, beforeRace?: () => void): { raced: () => boolean } {
  const open = fsp.open;
  let raced = false;
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    if (!raced && String(args[0]) === target) {
      raced = true;
      beforeRace?.();
      await appendFile(target, "written during capture\n");
    }
    return open(...args);
  });
  return { raced: () => raced };
}

async function gitBaseline(f: Fixture, id: string): Promise<Extract<ReviewBaseline, { kind: "checkpoint" }>> {
  const captured = await captureReviewCheckpoint(f.root, id, { scope: f.scope });
  assert.ok(captured.status === "ok" && captured.value.kind === "git", JSON.stringify(captured));
  if (captured.status !== "ok") throw new Error("expected a Git checkpoint");
  return { kind: "checkpoint", descriptor: captured.value, cwd: f.root, capturedAt: new Date().toISOString() };
}

async function gitFixture(f: Fixture, files: Record<string, string>): Promise<void> {
  await f.git("init", "-q");
  for (const [name, content] of Object.entries(files)) await writeFile(join(f.root, name), content);
  await f.git("add", ...Object.keys(files));
  await f.git("commit", "-q", "-m", "owned fixture commit");
}

async function pinRefs(f: Fixture): Promise<string> {
  return (await exec("git", ["for-each-ref", "--format=%(refname)"], { cwd: f.root })).stdout;
}

/** Shared assertions for one typed failure settled in either mode. */
async function assertSettled(f: Fixture, fallback: boolean, output: Awaited<ReturnType<typeof runReview>>, notices: string[],
  failure: { operation: string; reason: string }, runsBefore: number): Promise<void> {
  assert.deepEqual(output.evidenceFailure, failure);
  const token = `(${failure.operation}: ${failure.reason})`;
  assert.ok(notices.join("\n").includes(token) || (output.evidenceCoverageNotice ?? "").includes(token), "the cause is disclosed");
  if (fallback) {
    assert.equal(output.evidenceMethod, "tool-only-fallback");
    assert.equal(output.result?.verdict, "needs_changes");
    assert.equal(await reviewerRuns(f), runsBefore + 1);
    assert.match(output.evidenceCoverageNotice ?? "", /no snapshot coverage is available/);
  } else {
    assert.equal(output.noReviewReason, "snapshot_evidence_unavailable");
    assert.equal(output.result, undefined);
    assert.equal(await reviewerRuns(f), runsBefore);
    assert.match(notices.join("\n"), /Review disabled: .*snapshot-failure fallback is Off/s);
  }
}

for (const fallback of [true, false]) {
  const mode = fallback ? "On" : "Off";

  for (const [kind, entry] of [
    ["raw", "symlink target"], ["git", "symlink target"], ["raw", "filename"],
    ["git", "untracked filename"], ["git", "tracked filename"], ["raw", "FIFO"],
  ] as const) {
    // Only a tracked name can reach a host whose filesystem refuses the bytes:
    // a repository written elsewhere carries it in its index and history, and
    // checkout simply cannot create the file. A raw or untracked entry with
    // such a name exists only on disk, so it cannot arise on that host at all.
    const unreachable = (entry === "filename" || entry === "untracked filename") && !NON_UTF8_NAMES_STORABLE;
    test(`${kind} after-capture refuses an unrepresentable ${entry} (fallback ${mode})`, {
      skip: process.platform === "win32"
        || (unreachable ? "this filesystem refuses non-UTF-8 names (EILSEQ), so such an on-disk entry cannot exist here" : false),
    }, async () => {
      await fixture(async (f) => {
        if (kind === "git") await gitFixture(f, { "index.ts": "before\n" });
        else await writeFile(join(f.root, "index.ts"), "before\n");
        const baseline = await (kind === "git" ? gitBaseline : rawBaseline)(f, "entry-format-refusal");
        const window = windowWith(f, baseline);
        const records = kind === "git" ? join(f.root, ".git", SCRATCH_SUBDIR) : f.agentDir;
        const stored = await storeFiles(records);
        const refs = kind === "git" ? await pinRefs(f) : undefined;
        const path = join(f.root, "odd-entry");
        let rawName: Buffer | undefined;
        try {
          if (entry === "symlink target") {
            await symlink(Buffer.from([0x74, 0xff]), path);
          } else if (entry === "FIFO") {
            await exec("mkfifo", [path]);
          } else if (entry === "tracked filename" && !NON_UTF8_NAMES_STORABLE) {
            // This filesystem cannot hold the name: track it the way a checkout
            // of a repository written elsewhere does, in the index from raw
            // bytes with no worktree file behind it.
            const oid = f.gitInput(Buffer.from("unrepresentable name\n"), "hash-object", "-w", "--stdin");
            f.gitInput(Buffer.concat([Buffer.from(`100644 ${oid}\todd-entry`), Buffer.from([0xff, 0])]),
              "update-index", "-z", "--add", "--index-info");
          } else {
            const bytes = Buffer.concat([Buffer.from(path), Buffer.from([0xff])]);
            await writeFile(bytes, "unrepresentable name\n");
            rawName = bytes;
            if (entry === "tracked filename") await f.git("add", "--", ".");
          }
          const notices: string[] = [];
          const output = await runReview({ cwd: f.root, request: "review the change", before: baseline,
            config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
          await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
          assert.equal(window.baseline, baseline);
          assert.deepEqual(await storeFiles(records), stored, "nothing was published and capture scratch was removed");
          if (refs !== undefined) assert.equal(await pinRefs(f), refs, "the original pin is the only pin retained");
        } finally {
          if (rawName !== undefined) await unlink(rawName);
        }
      });
    });
  }

  for (const scenario of ["malformed Git config", "assume-unchanged entry"] as const) {
    test(`Git baseline with ${scenario} honors fallback ${mode}`, async () => {
      await fixture(async (f) => {
        await gitFixture(f, { "index.ts": "before\n" });
        const baseline = await gitBaseline(f, "ordinary-git-refusal");
        const window = windowWith(f, baseline);
        const refs = await pinRefs(f);
        const records = join(f.root, ".git", SCRATCH_SUBDIR);
        const stored = await storeFiles(records);
        const configPath = join(f.root, ".git", "config");
        const originalConfig = await readFile(configPath);
        const invalid = scenario === "malformed Git config";
        if (invalid) await writeFile(configPath, "[broken\n");
        else await f.git("update-index", "--assume-unchanged", "index.ts");
        await writeFile(join(f.root, "index.ts"), "after\n");
        const notices: string[] = [];
        try {
          const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
            checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
          await assertSettled(f, fallback, output, notices, invalid
            ? { operation: "baseline_verification", reason: "git_config_invalid" }
            : { operation: "settlement_capture", reason: "assume_unchanged_entry" }, 0);
          if (invalid) {
            assert.equal(await readFile(configPath, "utf8"), "[broken\n");
            const loaded = await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope });
            assert.equal(loaded.status, "unsupported");
            assert.equal(loaded.reason, "not_a_git_repository", "association reason stays unchanged");
          }
          if (!fallback) assert.equal(output.reviewedBaseline, undefined);
          else if (invalid) assert.equal(output.reviewedBaseline?.kind, "tool", "the unreadable Git basis is not handed back");
          else assert.equal(output.reviewedBaseline, baseline, "the verified historical baseline stays available");
          assert.deepEqual(await storeFiles(records), stored, "no Git checkpoint was published or removed");
        } finally { if (invalid) await writeFile(configPath, originalConfig); }
        assert.equal(await pinRefs(f), refs, "the prior Git pin was kept");
      });
    });
  }

  for (const scenario of ["corrupt index", "short index", "index corrupt between patch captures",
    "final audit refusal", "final audit with unconfirmed cleanup"] as const) {
    test(`Git ${scenario} handles evidence and cleanup separately (fallback ${mode})`, async (t) => {
      await fixture(async (f) => {
        await gitFixture(f, { "index.ts": "before\n" });
        const baseline = await gitBaseline(f, "git-audit-refusal");
        const window = windowWith(f, baseline);
        const refs = await pinRefs(f);
        const records = join(f.root, ".git", SCRATCH_SUBDIR);
        const stored = await storeFiles(records);
        const indexPath = join(f.root, ".git", "index");
        const index = await readFile(indexPath);
        const badIndexAtStart = scenario === "corrupt index" || scenario === "short index";
        const badIndexDuringCapture = scenario === "index corrupt between patch captures";
        const corrupt = scenario === "short index" ? index.subarray(0, 8) : Buffer.from(index).fill(0, 0, 4);
        const captureAfter = checkpoints.captureReviewAfterCheckpoint;
        let auditChanged = false;
        let blockedScratch: string | undefined;
        await writeFile(join(f.root, "index.ts"), "after\n");
        if (badIndexAtStart) await writeFile(indexPath, corrupt);
        else if (badIndexDuringCapture) t.mock.method(checkpoints, "captureReviewAfterCheckpoint", (...args: Parameters<typeof captureAfter>) => {
          const [root, id, before, options] = args;
          return captureAfter(root, id, before, { ...options, faultHooks: {
            betweenPatchCaptures: () => writeFile(indexPath, corrupt),
          } });
        });
        else t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof captureAfter>) => {
          const [root, id, before, options] = args;
          return captureAfter(root, id, before, { ...options, faultHooks: { afterUntrackedList: async () => {
            await f.git("update-index", "--assume-unchanged", "index.ts");
            auditChanged = true;
            if (scenario === "final audit with unconfirmed cleanup") {
              const remove = fsp.rm;
              t.mock.method(fsp, "rm", async (...args: Parameters<typeof remove>) => {
                const target = String(args[0]);
                if (dirname(target) === join(records, id) && target.split(sep).at(-1)?.startsWith("arm-")) {
                  blockedScratch = target;
                  throw Object.assign(new Error("fixture refused final audit cleanup"), { code: "EACCES" });
                }
                return remove(...args);
              });
            }
          } } });
        });
        try {
          const notices: string[] = [];
          const settle = () => runReview({ cwd: f.root, request: "review the edit", before: baseline,
            config: f.config, window, checkpointScope: f.scope, evidencePolicy: policy(fallback),
            notify: (message) => { notices.push(message); } });
          if (scenario === "final audit with unconfirmed cleanup") {
            await assert.rejects(settle(), /capturing after-checkpoint failed \(assume_unchanged_entry\)/);
            assert.equal(await reviewerRuns(f), 0, "unconfirmed cleanup never selects a substitute review");
            assert.deepEqual(notices, []);
            assert.ok(blockedScratch && (await lstat(blockedScratch)).isDirectory());
          } else {
            await assertSettled(f, fallback, await settle(), notices, { operation: "settlement_capture",
              reason: badIndexAtStart || badIndexDuringCapture ? "capture_integrity" : "assume_unchanged_entry" }, 0);
            assert.deepEqual(await storeFiles(records), stored, "no new Git record or its scratch remains");
          }
          if (badIndexAtStart || badIndexDuringCapture) assert.deepEqual(await readFile(indexPath), corrupt);
          else assert.ok(auditChanged, "the index flag changed after the initial audit");
          assert.equal(window.baseline, baseline);
        } finally {
          await writeFile(indexPath, index);
        }
        assert.equal(await pinRefs(f), refs, "the original pin survives and the new pin is removed");
      });
    });
  }

  for (const operation of ["settlement_capture", "window_comparison"] as const) {
    test(`owned Git metadata lost during ${operation} uses the configured outcome (fallback ${mode})`, async (t) => {
      await fixture(async (f) => {
        await gitFixture(f, { "index.ts": "before\n" });
        const baseline = await gitBaseline(f, "git-lost-during-settlement");
        const window = windowWith(f, baseline);
        await writeFile(join(f.root, "index.ts"), "after\n");
        const gitDir = join(f.root, ".git");
        const displaced = join(f.base, "owned-git-metadata");
        const storedRaw = await storeFiles(f.agentDir);
        let moved = false;
        const moveMetadata = async () => { await rename(gitDir, displaced); moved = true; };
        if (operation === "settlement_capture") {
          const capture = checkpoints.captureReviewAfterCheckpoint;
          t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof capture>) => {
            await moveMetadata();
            return capture(...args);
          });
        }
        const notices: string[] = [];
        try {
          const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
            checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); },
            onCheckpointComparison: operation === "window_comparison" ? moveMetadata : undefined });
          assert.ok(moved, "loss occurred after baseline verification");
          await assertSettled(f, fallback, output, notices, { operation, reason: "git_metadata_lost" }, 0);
          if (fallback) assert.equal(output.reviewedBaseline?.kind, "tool");
          else assert.equal(window.baseline, baseline);
          const warnings = notices.join("\n");
          assert.ok(warnings.includes(`${operation}: git_metadata_lost`), "the warning names the failing operation");
          if (operation === "window_comparison") {
            assert.match(warnings, /checkpoint cleanup: releasing the ephemeral after-checkpoint failed/i,
              "the unconfirmed release is warned about separately");
          } else {
            assert.doesNotMatch(warnings, /checkpoint cleanup:/i, "nothing was published or released");
            assert.deepEqual(await storeFiles(f.agentDir), storedRaw, "Git capture did not publish an incompatible raw record");
          }
        } finally {
          if (moved) await rename(displaced, gitDir);
        }
      });
    });
  }

  test(`raw ignore-policy refusal at settlement capture settles typed (fallback ${mode})`, { skip: POSIX_PERMISSIONS }, async () => {
    await fixture(async (f) => {
      const ignore = join(f.root, ".gitignore");
      await writeFile(ignore, "ignored.log\n");
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "ignore-policy");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const stored = await storeFiles(f.agentDir);
      await chmod(ignore, 0o000);
      const notices: string[] = [];
      try {
        const output = await runReview({ cwd: f.root, request: "ignore policy", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "ignore_policy" }, 0);
      } finally { await chmod(ignore, 0o600); }
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint record is left behind");
      assert.equal(window.baseline, baseline, "the verified basis is kept");
      assert.equal((await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope })).status, "ok");
    });
  });

  for (const scenario of ["broken .git pointer", "empty .git pointer", "malformed Git config", "missing HEAD commit", "malformed HEAD ref", "directory at index path"] as const) {
    test(`same-root Git with ${scenario} honors fallback ${mode}`, async () => {
      await fixture(async (f) => {
        await writeFile(join(f.root, "index.ts"), "before\n");
        const baseline = await rawBaseline(f, "raw-before-invalid-git");
        assert.equal(baseline.descriptor.kind, "raw");
        const recordPath = rawReviewCheckpointRecordPath(f.scope, f.root, baseline.descriptor);
        const beforeRecord = await readFile(recordPath);
        const window = windowWith(f, baseline);
        const isBrokenGitfile = scenario === "broken .git pointer" || scenario === "empty .git pointer";
        if (!isBrokenGitfile) await f.git("init", "-q");
        const gitDir = join(f.root, ".git");
        let damaged = join(gitDir, "index");
        let invalidBytes: string | undefined;
        if (isBrokenGitfile) {
          damaged = gitDir;
          invalidBytes = scenario === "empty .git pointer" ? "gitdir: \n" : "gitdir: missing\n";
        } else if (scenario === "malformed Git config") {
          damaged = join(gitDir, "config");
          invalidBytes = "[broken\n";
        } else if (scenario === "missing HEAD commit") {
          damaged = join(gitDir, "HEAD");
          const { stdout } = await exec("git", ["rev-parse", "--show-object-format"], { cwd: f.root });
          invalidBytes = `${"f".repeat(stdout.trim() === "sha256" ? 64 : 40)}\n`;
        } else if (scenario === "malformed HEAD ref") {
          await f.git("add", "index.ts");
          await f.git("commit", "-qm", "baseline");
          const head = await readFile(join(gitDir, "HEAD"), "utf8");
          assert.match(head, /^ref: refs\//);
          damaged = join(gitDir, head.trim().slice("ref: ".length));
          invalidBytes = "not a valid ref\n";
        }
        if (invalidBytes === undefined) await mkdir(damaged);
        else await writeFile(damaged, invalidBytes);
        await writeFile(join(f.root, "index.ts"), "after\n");
        const stored = await storeFiles(f.agentDir);
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
        assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint was published");
        assert.equal(window.baseline, baseline);
        assert.deepEqual(await readFile(recordPath), beforeRecord, "the original raw record is untouched");
        assert.equal((await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope })).status, "ok");
        if (invalidBytes === undefined) assert.ok((await lstat(damaged)).isDirectory());
        else assert.equal(await readFile(damaged, "utf8"), invalidBytes, "damaged Git metadata is untouched");
      });
    });
  }

  test(`a corrupt same-root Git index prevents snapshot comparison but honors fallback ${mode}`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-before-corrupt-index");
      const window = windowWith(f, baseline);
      await f.git("init", "-q");
      const corruptIndex = "not a Git index\n";
      await writeFile(join(f.root, ".git", "index"), corruptIndex);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const stored = await storeFiles(f.agentDir);
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no replacement or after-checkpoint was published");
      assert.equal(window.baseline, baseline);
      assert.equal((await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope })).status, "ok");
      assert.equal(await readFile(join(f.root, ".git", "index"), "utf8"), corruptIndex, "the live index was untouched");
    });
  });

  test(`an unreadable same-root Git index honors fallback ${mode}`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-before-unreadable-index");
      const window = windowWith(f, baseline);
      await f.git("init", "-q");
      await f.git("add", "index.ts");
      const indexPath = join(f.root, ".git", "index");
      const originalIndex = await readFile(indexPath);
      const stored = await storeFiles(f.agentDir);
      const copy = fsp.copyFile;
      let probe: string | undefined;
      t.mock.method(fsp, "copyFile", async (...args: Parameters<typeof copy>) => {
        if (String(args[0]) === indexPath) {
          probe = dirname(String(args[1]));
          throw Object.assign(new Error("fixture denied index copy"), { code: "EACCES" });
        }
        return copy(...args);
      });
      await writeFile(join(f.root, "index.ts"), "after\n");
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
      assert.ok(probe, "the index copy was attempted");
      await assert.rejects(lstat(probe), { code: "ENOENT" });
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint was published");
      assert.equal(window.baseline, baseline);
      assert.deepEqual(await readFile(indexPath), originalIndex, "the live index was untouched");
    });
  });

  test(`a Git index directory that cannot be listed honors fallback ${mode}`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-before-denied-index-listing");
      const window = windowWith(f, baseline);
      await f.git("init", "-q");
      await f.git("add", "index.ts");
      const stored = await storeFiles(f.agentDir);
      const list = fsp.readdir;
      let denied = false;
      t.mock.method(fsp, "readdir", async (...args: Parameters<typeof list>) => {
        if (String(args[0]) === join(f.root, ".git")) {
          denied = true;
          throw Object.assign(new Error("fixture denied Git index directory listing"), { code: "EACCES" });
        }
        return list(...args);
      });
      await writeFile(join(f.root, "index.ts"), "after\n");
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
      assert.ok(denied, "the index directory listing was attempted");
      assert.ok(!(await readdir(f.base)).some((entry) => entry.startsWith("pi-review-gate-index-")), "the index probe was removed");
      assert.deepEqual(await storeFiles(f.agentDir), stored, "no after-checkpoint was published");
      assert.equal(window.baseline, baseline);
    });
  });

  test(`raw capture race at settlement capture settles as capture integrity (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-race");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const stored = await storeFiles(f.agentDir);
      const race = raceOnOpen(t, join(f.root, "index.ts"));
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "race", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      assert.ok(race.raced());
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
      assert.deepEqual(await storeFiles(f.agentDir), stored, "the raced generation is removed, never published");
      if (fallback) assert.equal(output.reviewedBaseline, baseline, "bad evidence is never the response basis");
      assert.equal(window.baseline, baseline);
    });
  });

  test(`raw directory that can be listed but not searched honors fallback ${mode}`, { skip: POSIX_PERMISSIONS }, async () => {
    await fixture(async (f) => {
      const directory = join(f.root, "nested");
      await mkdir(directory);
      await writeFile(join(directory, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "unsearchable-directory");
      const window = windowWith(f, baseline);
      const stored = await storeFiles(f.agentDir);
      await writeFile(join(directory, "index.ts"), "after\n");
      await chmod(directory, 0o400);
      try {
        assert.deepEqual(await readdir(directory), ["index.ts"], "enumeration succeeds");
        await assert.rejects(lstat(join(directory, "index.ts")), { code: "EACCES" });
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "raw_checkpoint_failed" }, 0);
        assert.equal(window.baseline, baseline);
        assert.deepEqual(await storeFiles(f.agentDir), stored);
      } finally { await chmod(directory, 0o700); }
    });
  });

  for (const [operation, change] of [
    ["lstat", "deleted"], ["open", "deleted"], ["readlink", "deleted"], ["readdir", "directory deleted"],
    ["open", "swapped for symlink"], ["readlink", "swapped for file"], ["open", "swapped for FIFO"],
    ["open", "parent swapped for file"], ["open", "swapped for socket"],
  ] as const) {
    const posix = operation === "readlink" || change === "swapped for symlink" || change === "swapped for FIFO";
    const skip = (posix && process.platform === "win32") || (change === "swapped for socket" && process.platform !== "linux");
    test(`raw entry ${change} before ${operation} honors fallback ${mode}`, { skip }, async (t) => {
      await fixture(async (f) => {
        const parent = join(f.root, "entry-parent");
        const target = join(change === "parent swapped for file" ? parent : f.root, "vanishing");
        await writeFile(join(f.root, "index.ts"), "before\n");
        const baseline = await rawBaseline(f, "raw-vanishing-entry");
        const window = windowWith(f, baseline);
        if (change === "parent swapped for file") await mkdir(parent);
        if (operation === "readdir") await mkdir(target);
        else if (operation === "readlink") await symlink("index.ts", target);
        else await writeFile(target, "after\n");
        const stored = await storeFiles(f.agentDir);
        const socket = change === "swapped for socket" ? createServer() : undefined;
        let raced = false;
        const changeTarget = async (path: unknown, flags?: unknown): Promise<void> => {
          if (raced || String(path) !== target) return;
          if (change === "parent swapped for file") {
            await rename(parent, join(f.root, "old-parent"));
            await writeFile(parent, "not a directory\n");
          } else if (operation === "readdir") await fsp.rmdir(target);
          else {
            // Check before touching the fixture so a missing flag fails promptly
            // instead of leaving the real open waiting for a FIFO writer.
            if (change === "swapped for FIFO") {
              assert.equal(typeof flags, "number");
              assert.ok((Number(flags) & constants.O_NONBLOCK) !== 0, "the raw open must not block on a FIFO");
            }
            await unlink(target);
            if (change === "swapped for symlink") await symlink("index.ts", target);
            if (change === "swapped for file") await writeFile(target, "not a symlink\n");
            if (change === "swapped for FIFO") await exec("mkfifo", [target]);
            if (socket) await new Promise<void>((resolve, reject) => {
              socket.once("error", reject);
              socket.listen(target, resolve);
            });
          }
          raced = true;
        };
        if (operation === "lstat") {
          const real = fsp.lstat;
          t.mock.method(fsp, "lstat", async (...args: Parameters<typeof real>) => { await changeTarget(args[0]); return real(...args); });
        } else if (operation === "open") {
          const real = fsp.open;
          t.mock.method(fsp, "open", async (...args: Parameters<typeof real>) => { await changeTarget(args[0], args[1]); return real(...args); });
        } else if (operation === "readdir") {
          const real = fsp.readdir;
          t.mock.method(fsp, "readdir", async (...args: Parameters<typeof real>) => { await changeTarget(args[0]); return real(...args); });
        } else {
          const real = fsp.readlink;
          t.mock.method(fsp, "readlink", async (...args: Parameters<typeof real>) => { await changeTarget(args[0]); return real(...args); });
        }
        const notices: string[] = [];
        let output: Awaited<ReturnType<typeof runReview>>;
        try {
          output = await runReview({ cwd: f.root, request: "review the race", before: baseline, config: f.config, window,
            checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        } finally {
          if (socket?.listening) await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
        }
        assert.ok(raced, `the entry actually changed at ${operation}`);
        await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
        assert.deepEqual(await storeFiles(f.agentDir), stored, "the after-capture allocation did not survive");
        assert.equal(window.baseline, baseline);
      });
    });
  }

  test(`raw after-record publication failure settles typed and leaves no record (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-publish");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const stored = await storeFiles(f.agentDir);
      const open = fsp.open;
      let refused = 0;
      t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
        if (String(args[0]).endsWith("record.tmp")) { refused += 1; throw Object.assign(new Error("injected record write refusal"), { code: "EIO" }); }
        return open(...args);
      });
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "publish", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      assert.equal(refused, 1);
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "record_publication" }, 0);
      assert.deepEqual(await storeFiles(f.agentDir), stored, "the unpublished generation is removed");
      assert.equal(window.baseline, baseline);
    });
  });

  test(`a raw record writer whose close rejects keeps its cleanup diagnostic, never publication (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "raw-close");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const open = fsp.open;
      let closes = 0;
      t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!String(args[0]).endsWith("record.tmp")) return handle;
        const close = handle.close.bind(handle);
        // The descriptor is really closed (no fd leak); the close outcome is
        // reported as failed, so writer closure is not confirmed.
        return Object.assign(handle, { close: async () => { closes += 1; await close(); throw Object.assign(new Error("injected writer close failure"), { code: "EIO" }); } });
      });
      const notices: string[] = [];
      const stored = await storeFiles(f.agentDir);
      await assert.rejects(runReview({ cwd: f.root, request: "close", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } }),
      /capturing after-checkpoint failed \(cleanup_unconfirmed\): capture handle close failed: injected writer close failure; unpublished raw checkpoint generation retained/);
      assert.equal(closes, 1);
      // Writer settlement is uncertain: the unpublished generation is kept
      // with its record.tmp, and no record.json (descriptor) is published.
      const added = (await storeFiles(f.agentDir)).filter((path) => !stored.includes(path));
      assert.equal(added.filter((path) => path.endsWith(`${sep}record.tmp`) || path === "record.tmp").length, 1, JSON.stringify(added));
      assert.equal(added.filter((path) => path.endsWith("record.json")).length, 0, "no record is published");
      assert.equal(await reviewerRuns(f), 0, "no fallback reviewer starts");
      assert.doesNotMatch(notices.join("\n"), /record_publication|Review disabled/, "no evidence-unavailability outcome is reported");
      assert.equal(window.baseline, baseline);
      assert.equal(window.reviewHistory.length, 0);
    });
  });

  test(`a frozen reconstruction writer timed out without observed close stays unmarked (fallback ${mode})`, { skip: process.platform === "win32" }, async (t) => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "stable\n", "other.ts": "before\n" });
      const baseline = await gitBaseline(f, "git-writer-timeout");
      const window = windowWith(f, baseline);
      const refs = await pinRefs(f);
      await writeFile(join(f.root, "other.ts"), "after\n");
      // A Git that never finishes `apply --cached`; the runner's deadline kills
      // it and rejects without observing the child's close.
      const wrapper = join(f.base, "hanging-apply-git.sh");
      await writeFile(wrapper, `#!/bin/sh\nfor a in "$@"; do if [ "$a" = apply ]; then exec sleep 30; fi; done\nexec git "$@"\n`);
      await chmod(wrapper, 0o700);
      let compared: Awaited<ReturnType<typeof compareGitCheckpoints>> | undefined;
      t.mock.method(checkpoints, "compareReviewCheckpoints", async (root: string, before: ReviewCheckpointDescriptor, after: ReviewCheckpointDescriptor) => {
        if (before.kind !== "git" || after.kind !== "git") throw new Error("expected Git descriptors");
        compared = await compareGitCheckpoints(root, before.checkpoint, after.checkpoint, { gitPath: wrapper, timeoutMs: 2000 }, true);
        return compared as never;
      });
      await assert.rejects(runReview({ cwd: f.root, request: "writer timeout", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /comparing window failed \(git_failed\): git apply timed out/);
      assert.ok(compared?.status === "failed" && compared.reason === "git_failed", JSON.stringify(compared));
      assert.equal((compared as { evidenceUnavailableStage?: unknown }).evidenceUnavailableStage, undefined);
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline);
      assert.equal(await pinRefs(f), refs, "the after-checkpoint pin is still released");
    });
  });

  test(`concurrent ignore-file reads settle first and a delayed close failure wins over a refusal (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await mkdir(join(f.root, "sub"));
      const refusedIgnore = join(f.root, ".gitignore"), closingIgnore = join(f.root, "sub", ".gitignore");
      await writeFile(refusedIgnore, "ignored.log\n");
      await writeFile(closingIgnore, "other.log\n");
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "ignore-close-order");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const open = fsp.open;
      let refused = 0, closeSettled = false;
      t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
        if (String(args[0]) === refusedIgnore) { refused += 1; throw Object.assign(new Error("injected ignore read refusal"), { code: "EACCES" }); }
        const handle = await open(...args);
        if (String(args[0]) !== closingIgnore) return handle;
        const close = handle.close.bind(handle);
        return Object.assign(handle, { close: async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await close();
          closeSettled = true;
          throw Object.assign(new Error("injected delayed ignore close failure"), { code: "EIO" });
        } });
      });
      const notices: string[] = [];
      await assert.rejects(runReview({ cwd: f.root, request: "ignore close order", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } }),
      /capturing after-checkpoint failed \(raw_checkpoint_failed\): capture handle close failed: injected delayed ignore close failure/);
      assert.equal(refused, 1);
      assert.equal(closeSettled, true, "settlement waited for the other read's close");
      assert.equal(await reviewerRuns(f), 0, "no fallback reviewer starts");
      assert.doesNotMatch(notices.join("\n"), /ignore_policy|Review disabled/, "no evidence-unavailability outcome is reported");
      assert.equal(window.baseline, baseline);
    });
  });

  test(`an ignore matcher error is ignore policy only before spawn; after spawn it keeps its cleanup diagnostic (fallback ${mode})`, async (t) => {
    const childProcess = require("node:child_process") as typeof import("node:child_process");
    const { EventEmitter } = require("node:events") as typeof import("node:events");
    await fixture(async (f) => {
      await writeFile(join(f.root, ".gitignore"), "ignored.log\n");
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "matcher-error");
      await writeFile(join(f.root, "index.ts"), "after\n");
      const spawn = childProcess.spawn;
      for (const started of [false, true]) {
        let matchers = 0;
        // Seam for the matcher child only: a failed spawn (no pid) or a started
        // child that emits `error` (a failed kill) and never reports close. No
        // real matcher process is started; every other spawn is real.
        const mocked = t.mock.method(childProcess, "spawn", ((...args: Parameters<typeof spawn>) => {
          if (!(args[1] as readonly string[] | undefined)?.includes("check-ignore")) return (spawn as (...a: unknown[]) => unknown)(...args);
          matchers += 1;
          const fake = Object.assign(new EventEmitter(), {
            pid: started ? 4242 : undefined, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => false,
            stdin: Object.assign(new EventEmitter(), { end: () => {
              setImmediate(() => fake.emit("error", Object.assign(new Error(started ? "kill EPERM" : "spawn git ENOENT"), { code: started ? "EPERM" : "ENOENT" })));
            } }),
          });
          return fake;
        }) as unknown as typeof spawn);
        const window = windowWith(f, baseline);
        const notices: string[] = [];
        const runsBefore = await reviewerRuns(f);
        const run = runReview({ cwd: f.root, request: `matcher ${started}`, before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        if (started) {
          await assert.rejects(run, /capturing after-checkpoint failed \(raw_checkpoint_failed\): ignore matcher failed before settlement: kill EPERM/);
          assert.equal(await reviewerRuns(f), runsBefore, "no fallback reviewer starts");
          assert.doesNotMatch(notices.join("\n"), /ignore_policy|Review disabled/);
        } else {
          const output = await run;
          await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "ignore_policy" }, runsBefore);
          if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
        }
        mocked.mock.restore();
        assert.equal(matchers, 1);
        assert.equal(window.baseline, baseline);
      }
    });
  });

  test(`an ignore initializer error is ignore policy only before spawn; a started writer keeps its scratch and cleanup diagnostic (fallback ${mode})`, async (t) => {
    const childProcess = require("node:child_process") as typeof import("node:child_process");
    const { EventEmitter } = require("node:events") as typeof import("node:events");
    await fixture(async (f) => {
      await writeFile(join(f.root, ".gitignore"), "ignored.log\n");
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "init-error");
      await writeFile(join(f.root, "index.ts"), "after\n");
      const spawn = childProcess.spawn;
      const scratches = async (): Promise<string[]> => (await readdir(f.base)).filter((name) => name.startsWith("pi-review-gate-ignore-"));
      for (const started of [false, true]) {
        let initializers = 0;
        // Seam for the initializer only: a failed spawn (no pid) or a started
        // writer that emits `error` and never reports close. No real
        // initializer process is started; every other spawn is real.
        const mocked = t.mock.method(childProcess, "spawn", ((...args: Parameters<typeof spawn>) => {
          const argv = args[1] as readonly string[] | undefined;
          if (!(argv?.includes("init") && argv.includes("--bare"))) return (spawn as (...a: unknown[]) => unknown)(...args);
          initializers += 1;
          const fake = Object.assign(new EventEmitter(), { pid: started ? 4243 : undefined, kill: () => false });
          setImmediate(() => fake.emit("error", Object.assign(new Error(started ? "kill EPERM" : "spawn git ENOENT"), { code: started ? "EPERM" : "ENOENT" })));
          return fake;
        }) as unknown as typeof spawn);
        const window = windowWith(f, baseline);
        const notices: string[] = [];
        const runsBefore = await reviewerRuns(f);
        const before = await scratches();
        const run = runReview({ cwd: f.root, request: `init ${started}`, before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
        if (started) {
          await assert.rejects(run, /capturing after-checkpoint failed \(raw_checkpoint_failed\): ignore matcher initialization failed before settlement; scratch retained at .*: kill EPERM/);
          assert.equal(await reviewerRuns(f), runsBefore, "no fallback reviewer starts");
          assert.doesNotMatch(notices.join("\n"), /ignore_policy|Review disabled/);
          assert.equal((await scratches()).length, before.length + 1, "the unconfirmed writer's scratch is retained");
        } else {
          await assertSettled(f, fallback, await run, notices, { operation: "settlement_capture", reason: "ignore_policy" }, runsBefore);
          assert.deepEqual(await scratches(), before, "a failed spawn's scratch is removed");
          if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
        }
        mocked.mock.restore();
        assert.equal(initializers, 1);
        assert.equal(window.baseline, baseline);
      }
    });
  });

  test(`parallel frozen blob checks both settle and a runner rejection wins over a settled refusal (fallback ${mode})`, { skip: process.platform === "win32" }, async (t) => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "stable\n", "other.ts": "before\n" });
      const baseline = await gitBaseline(f, "git-blob-order");
      const window = windowWith(f, baseline);
      const refs = await pinRefs(f);
      const blobIds = async (...args: string[]) => (await exec("git", args, { cwd: f.root })).stdout.trim().split("\n");
      const [stableBlob, beforeBlob] = await blobIds("rev-parse", "HEAD:index.ts", "HEAD:other.ts");
      await writeFile(join(f.root, "other.ts"), "after\n");
      const [afterBlob] = await blobIds("hash-object", "--no-filters", "other.ts");
      const requestFor = (blob: string) => `${[stableBlob, blob].sort().join("\n")}\n`;
      const beforeInput = requestFor(beforeBlob), afterInput = requestFor(afterBlob);
      assert.notEqual(beforeInput, afterInput);

      // Match complete stdin, never arrival order. The sentinel preserves the
      // trailing newline through shell command substitution. The before check
      // closes with an incomplete object list; the after check is killed by
      // the real runner deadline. exec leaves no sleeping grandchild.
      const wrapper = join(f.base, "blob-check-git.sh");
      await writeFile(wrapper, `#!/bin/sh
for a in "$@"; do
  if [ "$a" = --batch-check ]; then
    request=$(cat && printf '.') || exit 128
    case "$request" in
      '${beforeInput}.') exit 0 ;;
      '${afterInput}.') exec sleep 30 ;;
      *) echo 'unexpected frozen blob request' >&2; exit 128 ;;
    esac
  fi
done
exec git "$@"
`);
      await chmod(wrapper, 0o700);
      const isBlobCheck = (command: string, args?: readonly string[]) =>
        command === wrapper && args?.at(-2) === "cat-file" && args.at(-1) === "--batch-check";
      type Check = { input: string; outcome?: PromiseSettledResult<gitRunner.GitRunOutput> };
      const checks: Check[] = [];
      const runGitWithInput = gitRunner.runGitWithInput;
      t.mock.method(gitRunner, "runGitWithInput", (...args: Parameters<typeof runGitWithInput>) => {
        const running = runGitWithInput(...args);
        if (isBlobCheck(args[0], args[2])) {
          const check: Check = { input: args[3].toString("utf8") };
          checks.push(check);
          // Observe the same promise the comparison uses; do not alter how it settles.
          void running.then(
            (value) => { check.outcome = { status: "fulfilled", value }; },
            (reason: unknown) => { check.outcome = { status: "rejected", reason }; },
          );
        }
        return running;
      });
      const childProcess = require("node:child_process") as typeof import("node:child_process");
      const spawn = childProcess.spawn;
      type Close = { code: number | null; signal: NodeJS.Signals | null };
      const closes: Promise<Close>[] = [];
      t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
        const child = spawn(...args);
        if (isBlobCheck(args[0], args[1])) {
          closes.push(new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal }))));
        }
        return child;
      });

      let compared: Awaited<ReturnType<typeof checkpoints.compareReviewCheckpoints>> | undefined;
      let checksAtComparison: Check[] = [];
      const compare = checkpoints.compareReviewCheckpoints;
      t.mock.method(checkpoints, "compareReviewCheckpoints", async (...args: Parameters<typeof compare>) => {
        const [root, before, after, options] = args;
        if (before.kind !== "git" || after.kind !== "git") throw new Error("expected Git descriptors");
        const newPins = (await pinRefs(f)).trim().split("\n").filter((ref) => !refs.split("\n").includes(ref));
        assert.deepEqual(newPins, [after.checkpoint.ref], "the comparison sees the newly published after pin");
        compared = await compare(root, before, after, { ...options, gitPath: wrapper, timeoutMs: 2000 });
        checksAtComparison = checks.map((check) => ({ ...check }));
        return compared;
      });
      const notices: string[] = [];
      let closed: Close[];
      try {
        await assert.rejects(runReview({ cwd: f.root, request: "blob order", before: baseline, config: f.config, window,
          checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } }),
        /comparing window failed \(git_failed\): git cat-file timed out after 2000ms/);
      } finally {
        // The timeout rejects before close. Observe both real closes even if
        // the review result assertion fails, before removing the fixture.
        closed = await Promise.all(closes);
      }
      assert.deepEqual(closed.sort((a, b) => (a.signal ?? "").localeCompare(b.signal ?? "")), [
        { code: 0, signal: null }, { code: null, signal: "SIGKILL" },
      ], "one real close was clean and the other followed the runner's kill");
      assert.deepEqual(checksAtComparison.map(({ input }) => input).sort(), [beforeInput, afterInput].sort(),
        "exactly one check per frozen tree ran before comparison returned");
      assert.deepEqual(checksAtComparison.find(({ input }) => input === beforeInput)?.outcome,
        { status: "fulfilled", value: { code: 0, stdout: Buffer.alloc(0), stderr: "" } },
        "the before check's closed, empty output caused the settled refusal");
      const afterOutcome = checksAtComparison.find(({ input }) => input === afterInput)?.outcome;
      assert.ok(afterOutcome?.status === "rejected" && afterOutcome.reason instanceof GitCheckpointError,
        "the after check's runner had rejected before comparison returned");
      const timeout = "git cat-file timed out after 2000ms";
      assert.equal(afterOutcome.reason.message, timeout);
      assert.equal(afterOutcome.reason.reason, "git_failed");
      assert.deepEqual(compared, { status: "failed", reason: "git_failed", detail: timeout }, "the unmarked runner failure wins");
      assert.equal(await reviewerRuns(f), 0, "no fallback reviewer starts");
      assert.deepEqual(notices, [], "no fallback notice is sent");
      assert.equal(window.baseline, baseline);
      assert.equal(await pinRefs(f), refs, "the after-checkpoint pin is still released");
    });
  });

  test(`a settled frozen blob-content refusal settles as frozen comparison (fallback ${mode})`, { skip: process.platform === "win32" }, async (t) => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "stable\n", "other.ts": "before\n" });
      const baseline = await gitBaseline(f, "git-blob-content");
      const window = windowWith(f, baseline);
      const refs = await pinRefs(f);
      await writeFile(join(f.root, "other.ts"), "after\n");
      // Only `cat-file blob` exits nonzero after metadata verification succeeded.
      const wrapper = join(f.base, "blob-content-git.sh");
      await writeFile(wrapper, `#!/bin/sh\nprev=""\nfor a in "$@"; do if [ "$prev" = cat-file ] && [ "$a" = blob ]; then echo "fatal: injected blob read refusal" >&2; exit 128; fi; prev="$a"; done\nexec git "$@"\n`);
      await chmod(wrapper, 0o700);
      t.mock.method(checkpoints, "compareReviewCheckpoints", async (root: string, before: ReviewCheckpointDescriptor, after: ReviewCheckpointDescriptor) => {
        if (before.kind !== "git" || after.kind !== "git") throw new Error("expected Git descriptors");
        return await compareGitCheckpoints(root, before.checkpoint, after.checkpoint, { gitPath: wrapper }, true) as never;
      });
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "blob content", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "window_comparison", reason: "frozen_comparison" }, 0);
      assert.equal(await pinRefs(f), refs, "the after-checkpoint pin is released");
      if (fallback) assert.equal(output.reviewedBaseline, baseline);
    });
  });

  test(`raw retry publication failure keeps the tool basis (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const toolBasis: ReviewBaseline = { kind: "tool", cwd: f.root, capturedAt: new Date().toISOString() };
      const window = windowWith(f, toolBasis);
      const open = fsp.open;
      t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
        if (String(args[0]).endsWith("record.tmp")) throw Object.assign(new Error("injected record write refusal"), { code: "EIO" });
        return open(...args);
      });
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "retry", before: toolBasis, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "settlement_retry", reason: "record_publication" }, 0);
      const left = (await storeFiles(f.agentDir)).filter((path) => path.endsWith("record.json") || path.endsWith("record.tmp"));
      assert.deepEqual(left, [], "no recovered record is published");
      if (fallback) assert.equal(output.reviewedBaseline, toolBasis, "the existing tool basis is kept, never a new snapshot");
    });
  });

  test(`Git untracked capture race at settlement capture settles typed with the pin released (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "before\n" });
      const baseline = await gitBaseline(f, "git-race");
      const window = windowWith(f, baseline);
      const refs = await pinRefs(f);
      await writeFile(join(f.root, "new.ts"), "untracked\n");
      const race = raceOnOpen(t, join(f.root, "new.ts"));
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "git race", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      assert.ok(race.raced());
      await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_integrity" }, 0);
      assert.equal(await pinRefs(f), refs, "the failed arm's own pin was removed; the baseline pin is kept");
      if (fallback) assert.equal(output.reviewedBaseline, baseline);
    });
  });

  test(`a plain Git frozen reconstruction failure settles typed instead of escaping (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "stable\n", "other.ts": "before\n" });
      const baseline = await gitBaseline(f, "git-frozen");
      const window = windowWith(f, baseline);
      const refs = await pinRefs(f);
      await writeFile(join(f.root, "other.ts"), "after\n");
      // Real repository damage that only frozen reconstruction reads: the
      // unchanged tracked blob both records reference. Both records, pins and
      // base commit still verify.
      const content = Buffer.from("stable\n");
      const { createHash } = await import("node:crypto");
      const blob = createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content])).digest("hex");
      await unlink(join(f.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "frozen", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "window_comparison", reason: "frozen_comparison" }, 0);
      assert.equal(await pinRefs(f), refs, "the after-checkpoint pin is released");
      if (fallback) assert.equal(output.reviewedBaseline, baseline);
    });
  });

  test(`a Git descriptor that disagrees with its digest-verified record is never trusted (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await gitFixture(f, { "index.ts": "before\n" });
      const intact = await gitBaseline(f, "git-binding");
      if (intact.descriptor.kind !== "git") throw new Error("expected Git");
      const damaged: ReviewBaseline = { ...intact, descriptor: { kind: "git", checkpoint: { ...intact.descriptor.checkpoint, base: "1".repeat(40) } } };
      const window = windowWith(f, damaged);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "binding", before: damaged, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "baseline_verification", reason: "descriptor_record_mismatch" }, 0);
      if (fallback) {
        assert.equal(output.reviewedBaseline?.kind, "tool", "the damaged descriptor is never a response basis");
        assert.notEqual(window.baseline, damaged);
      } else assert.equal(window.baseline, damaged);
    });
  });

  test(`an unconfirmed owned cleanup after a capture race keeps its diagnostic and retains the artifact (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "cleanup-unconfirmed");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const stored = await storeFiles(f.agentDir);
      raceOnOpen(t, join(f.root, "index.ts"));
      const remove = fsp.rm;
      t.mock.method(fsp, "rm", async (...args: Parameters<typeof remove>) => {
        if (String(args[0]).startsWith(f.agentDir) && args[1]?.recursive === true) throw Object.assign(new Error("injected owned cleanup failure"), { code: "EACCES" });
        return remove(...args);
      });
      await assert.rejects(runReview({ cwd: f.root, request: "cleanup", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /capturing after-checkpoint failed \(raw_checkpoint_failed\): injected owned cleanup failure/);
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline);
      assert.equal(window.reviewHistory.length, 0);
      assert.ok((await storeFiles(f.agentDir)).length > stored.length, "the unconfirmed generation is retained, not deleted");
    });
  });

  test(`a capture race that raced cancellation is neither a fallback nor a cancellation (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "race-cancel");
      const window = windowWith(f, baseline);
      await writeFile(join(f.root, "index.ts"), "after\n");
      const controller = new AbortController();
      raceOnOpen(t, join(f.root, "index.ts"), () => controller.abort("escape"));
      await assert.rejects(runReview({ cwd: f.root, request: "raced cancel", before: baseline, config: f.config, window,
        checkpointScope: f.scope, evidencePolicy: policy(fallback), signal: controller.signal }), /capturing after-checkpoint failed \(raw_checkpoint_failed\): file raced/);
      assert.equal(await reviewerRuns(f), 0);
      assert.equal(window.baseline, baseline);
    });
  });

  test(`stage provenance is refused for cancellation, unconfirmed cleanup, or another operation (fallback ${mode})`, async (t) => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "forged-stage");
      await writeFile(join(f.root, "index.ts"), "after\n");
      for (const reason of ["cleanup_unconfirmed", "aborted"] as const) {
        const capture = t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async () =>
          ({ status: "failed" as const, reason, detail: "owned pin removal unconfirmed", evidenceUnavailableStage: "capture_integrity" as const }));
        await assert.rejects(runReview({ cwd: f.root, request: reason, before: baseline, config: f.config, window: windowWith(f, baseline),
          checkpointScope: f.scope, evidencePolicy: policy(fallback) }), new RegExp(`capturing after-checkpoint failed \\(${reason}\\)`));
        capture.mock.restore();
      }
      const stored = await storeFiles(f.agentDir);
      const compare = t.mock.method(checkpoints, "compareReviewCheckpoints", async () =>
        ({ status: "failed" as const, reason: "git_failed" as const, detail: "scratch index removal failed", evidenceUnavailableStage: "record_publication" as const }));
      await assert.rejects(runReview({ cwd: f.root, request: "wrong operation", before: baseline, config: f.config, window: windowWith(f, baseline),
        checkpointScope: f.scope, evidencePolicy: policy(fallback) }), /comparing window failed \(git_failed\)/);
      compare.mock.restore();
      assert.deepEqual(await storeFiles(f.agentDir), stored, "the after-checkpoint is still released");
      assert.equal(await reviewerRuns(f), 0);
    });
  });
}

test("an initial Primary On fallback after a real capture race names the failed stage", async (t) => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const baseline = await rawBaseline(f, "primary-race");
    const window = windowWith(f, baseline);
    await writeFile(join(f.root, "index.ts"), "after\n");
    raceOnOpen(t, join(f.root, "index.ts"));
    const notices: string[] = [];
    const output = await runReview({ cwd: f.root, request: "/review-now", before: baseline, config: f.config, window,
      checkpointScope: f.scope, evidencePolicy: primaryOn({}), notify: (message) => { notices.push(message); } });
    assert.deepEqual(output.evidenceFailure, { operation: "settlement_capture", reason: "capture_integrity" });
    assert.equal(output.evidenceMethod, "tool-only-fallback");
    assert.equal(output.result?.verdict, "needs_changes");
    assert.match(notices.join("\n"), /snapshot-failure fallback.*\(settlement_capture: capture_integrity\).*Cause: capturing after-checkpoint failed \(capture_integrity\)/s);
    assert.equal(await reviewerRuns(f), 1);
    if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
  });
});

// #1200: every Primary settlement acquisition carries the configured deadline,
// and an expired one is disclosed as a timeout under the existing dispositions.
const CAPTURE_TIMEOUT = {
  status: "failed" as const, reason: "raw_checkpoint_failed" as const,
  detail: "Review checkpoint capture timed out after 1234 ms.", evidenceCaptureFailure: true as const,
};
for (const fallback of [true, false]) {
  const mode = fallback ? "On" : "Off";
  for (const basis of ["raw", "git", "legacy git", "legacy snapshot", "tool recovery"] as const) {
    test(`a ${basis} settlement capture timeout warns and honors fallback ${mode}`, async (t) => {
      await fixture(async (f) => {
        if (basis.endsWith("git")) await gitFixture(f, { "index.ts": "before\n" });
        else await writeFile(join(f.root, "index.ts"), "before\n");
        let baseline: ReviewBaseline;
        if (basis === "raw") baseline = await rawBaseline(f, "timeout");
        else if (basis === "git") baseline = await gitBaseline(f, "timeout");
        else if (basis === "legacy git") {
          const { descriptor, ...rest } = await gitBaseline(f, "timeout");
          if (descriptor.kind !== "git") throw new Error("expected a Git checkpoint");
          baseline = { ...rest, kind: "git", descriptor: descriptor.checkpoint };
        } else if (basis === "legacy snapshot") {
          baseline = { kind: "snapshot", snapshot: await capture.createWorkspaceSnapshot(f.root, { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes }) };
        } else baseline = { kind: "tool", cwd: f.root, capturedAt: new Date().toISOString() };
        const refs = basis.endsWith("git") ? await pinRefs(f) : undefined;
        const window = windowWith(f, baseline);
        await writeFile(join(f.root, "index.ts"), "after\n");
        const budgets: unknown[] = [];
        const expire = async (...args: unknown[]) => {
          budgets.push((args.at(-1) as { reviewCaptureTimeoutMs?: number }).reviewCaptureTimeoutMs);
          return CAPTURE_TIMEOUT;
        };
        if (basis === "legacy snapshot") {
          t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new ReviewEvidenceCaptureFailure(CAPTURE_TIMEOUT.detail); });
        } else t.mock.method(checkpoints, basis === "tool recovery" ? "captureReviewCheckpoint" : "captureReviewAfterCheckpoint", expire);
        const session = {};
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, window,
          config: { ...f.config, reviewCaptureTimeoutMs: 1234 }, checkpointScope: f.scope,
          evidencePolicy: { ...policy(fallback, "primary"), session }, notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, {
          operation: basis === "tool recovery" ? "settlement_retry" : "settlement_capture", reason: "capture_timeout" }, 0);
        const warning = notices.find((notice) => notice.startsWith(fallback ? "WARNING: Review evidence method:" : "WARNING: Review disabled:"));
        assert.match(warning ?? "", /Review checkpoint capture timed out after 1234 ms/);
        assert.deepEqual(session, fallback ? { primarySnapshotFallback: true } : {});
        if (basis !== "legacy snapshot") assert.deepEqual(budgets, [1234]);
        if (refs !== undefined) assert.equal(await pinRefs(f), refs, "the historical pin is neither released nor replaced");
        if (!fallback) assert.equal(window.baseline, baseline, "Off keeps the pending basis for a retry");
        if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
      });
    });
  }

  test(`a timed-out acquisition handoff names the deadline (fallback ${mode})`, async () => {
    await fixture(async (f) => {
      await writeFile(join(f.root, "index.ts"), "before\n");
      const baseline = await rawBaseline(f, "timeout-handoff");
      const window = windowWith(f, baseline);
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, window, config: f.config, checkpointScope: f.scope,
        evidenceCaptureFailure: new ReviewEvidenceCaptureFailure(CAPTURE_TIMEOUT.detail),
        evidencePolicy: policy(fallback, "primary"), notify: (message) => { notices.push(message); } });
      await assertSettled(f, fallback, output, notices, { operation: "evidence_acquisition", reason: "capture_timeout" }, 0);
      assert.match(notices.join("\n"), /Review checkpoint capture timed out after 1234 ms/);
      if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
    });
  });

  for (const basis of ["raw", "git", "legacy git"] as const) {
    // Unmocked: the real capture exceeds a deadline it can never meet.
    test(`a real ${basis} settlement capture past its deadline leaves no checkpoint behind (fallback ${mode})`, async () => {
      await fixture(async (f) => {
        if (basis === "raw") await writeFile(join(f.root, "index.ts"), "before\n");
        else await gitFixture(f, { "index.ts": "before\n" });
        const checkpoint = await (basis === "raw" ? rawBaseline : gitBaseline)(f, "real-timeout");
        const { descriptor } = checkpoint;
        const baseline: ReviewBaseline = basis === "legacy git" && descriptor.kind === "git"
          ? { kind: "git", descriptor: descriptor.checkpoint, cwd: f.root, capturedAt: checkpoint.capturedAt } : checkpoint;
        const window = windowWith(f, baseline);
        const owned = async () => basis === "raw"
          ? (await storeFiles(f.agentDir)).filter((path) => path.includes("record.")) : await pinRefs(f);
        const before = await owned();
        await writeFile(join(f.root, "index.ts"), "after\n");
        const notices: string[] = [];
        const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, window,
          config: { ...f.config, reviewCaptureTimeoutMs: 1 }, checkpointScope: f.scope,
          evidencePolicy: policy(fallback, "primary"), notify: (message) => { notices.push(message); } });
        await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_timeout" }, 0);
        assert.deepEqual(await owned(), before);
        if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
      });
    });
  }
}

test("a cancellation that lands with a capture timeout stays a cancellation", async (t) => {
  await fixture(async (f) => {
    await writeFile(join(f.root, "index.ts"), "before\n");
    const baseline = await rawBaseline(f, "cancelled-timeout");
    const window = windowWith(f, baseline);
    const controller = new AbortController();
    t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async () => {
      controller.abort(new Error("user cancelled"));
      return { status: "failed" as const, reason: "aborted" as const, detail: "Operation cancelled." };
    });
    const session = {};
    const notices: string[] = [];
    const output = await runReview({ cwd: f.root, request: "review", before: baseline, window, signal: controller.signal,
      config: { ...f.config, reviewCaptureTimeoutMs: 1234 }, checkpointScope: f.scope,
      evidencePolicy: { ...policy(true, "primary"), session }, notify: (message) => { notices.push(message); } });
    assert.equal(output.result?.error, "aborted");
    assert.equal(output.evidenceFailure, undefined);
    assert.doesNotMatch(notices.join("\n"), /timed out|fallback|Review disabled/);
    assert.deepEqual(session, {});
    assert.equal(window.baseline, baseline);
    assert.equal(await reviewerRuns(f), 0);
  });
});

// #1200: the candidate after-values and the after-checkpoint are one
// acquisition under one elapsed budget.
const CANDIDATES = ["one.txt", "two.txt", "three.txt"];
const BUDGET_MS = 400;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A window whose own recorded writes make every named file an in-root candidate. */
async function candidateWindow(f: Fixture, kind: "raw" | "git", id: string) {
  const files = Object.fromEntries(CANDIDATES.map((name) => [name, "before\n"]));
  if (kind === "git") await gitFixture(f, files);
  else for (const name of CANDIDATES) await writeFile(join(f.root, name), files[name]!);
  const baseline = await (kind === "git" ? gitBaseline : rawBaseline)(f, id);
  const window = windowWith(f, baseline);
  const exchangeSequence = window.activeExchange!.sequence;
  const snapshotOptions = { maxFileBytes: f.config.maxFileBytes, maxSnapshotBytes: f.config.maxSnapshotBytes };
  for (const name of CANDIDATES) {
    const write = { toolName: "write", toolInput: { path: name, content: "after\n" } };
    await recordToolCallEvidence({ state: window.evidence, cwd: f.root, ...write, snapshotOptions, exchangeSequence });
    await writeFile(join(f.root, name), "after\n");
    recordToolResultEvidence({ state: window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence });
  }
  assert.equal(window.evidence.candidates.size, CANDIDATES.length);
  const owned = async () => kind === "raw"
    ? (await storeFiles(f.agentDir)).filter((path) => path.includes("record.")) : await pinRefs(f);
  return { baseline, window, exchange: window.activeExchange, owned, before: await owned() };
}

for (const fallback of [true, false]) {
  const mode = fallback ? "On" : "Off";
  for (const kind of ["raw", "git"] as const) {
    // "during": the read itself observes the expiry. "late": the last read
    // returns a value after it. "shared": the reads alone fit the budget, and so
    // would the checkpoint alone; only their sum does not.
    for (const when of ["during", "late", "shared"] as const) {
      // "shared" needs the reads to fit, so it leaves a busy machine more room.
      const budgetMs = when === "shared" ? 2_000 : BUDGET_MS;
      test(`a ${kind} settlement whose candidate reads exhaust the budget (${when}) publishes nothing (fallback ${mode})`, async (t) => {
        await fixture(async (f) => {
          const { baseline, window, exchange, owned, before } = await candidateWindow(f, kind, `candidate-${when}`);
          const realSnapshot = capture.createPathSnapshot, realCapture = checkpoints.captureReviewAfterCheckpoint;
          let reads = 0, captures = 0, sharedSignal: AbortSignal | undefined;
          t.mock.method(capture, "createPathSnapshot", async (...args: Parameters<typeof realSnapshot>) => {
            // Only the settlement's own reads carry its deadline; the fallback's
            // later tool-evidence reads must behave normally.
            if (captures > 0) return realSnapshot(...args);
            reads += 1;
            sharedSignal ??= args[2].signal;
            assert.equal(args[2].signal, sharedSignal, "one deadline covers every read");
            if (when === "during") await sleep(budgetMs + 50);
            const value = await realSnapshot(...args);
            if (when === "late" && reads === CANDIDATES.length) await sleep(budgetMs + 50);
            if (when === "shared" && reads === 1) await sleep(budgetMs * 0.6);
            return value;
          });
          t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realCapture>) => {
            captures += 1;
            assert.equal(args[3]?.signal, sharedSignal, "the checkpoint continues the reads' deadline");
            if (when === "shared") {
              assert.equal(sharedSignal!.aborted, false, "the reads alone fit the budget");
              await sleep(budgetMs * 0.6);
            }
            const result = await realCapture(...args);
            assert.deepEqual(await owned(), before, "no late checkpoint is left published");
            return result;
          });
          const session = {};
          const notices: string[] = [];
          const output = await runReview({ cwd: f.root, request: "review the edit", before: baseline, window, evidence: window.evidence,
            config: { ...f.config, reviewCaptureTimeoutMs: budgetMs }, checkpointScope: f.scope,
            evidencePolicy: { ...policy(fallback, "primary"), session }, notify: (message) => { notices.push(message); } });
          assert.equal(reads, when === "during" ? 1 : CANDIDATES.length, "no read starts after the budget expired");
          assert.equal(captures, 1);
          await assertSettled(f, fallback, output, notices, { operation: "settlement_capture", reason: "capture_timeout" }, 0);
          assert.match(notices.join("\n"), new RegExp(`Review checkpoint capture timed out after ${budgetMs} ms`));
          assert.deepEqual(session, fallback ? { primarySnapshotFallback: true } : {});
          assert.deepEqual(await owned(), before);
          assert.equal((await loadReviewCheckpoint(f.root, baseline.descriptor, { scope: f.scope })).status, "ok");
          if (!fallback) {
            assert.equal(window.baseline, baseline, "Off keeps the pending basis for a retry");
            assert.equal(window.activeExchange, exchange);
          }
          if (window.bundleDir) await rm(window.bundleDir, { recursive: true, force: true });
        });
      });
    }
  }
}

for (const order of ["before the deadline", "after the deadline", "while the expired checkpoint settles"] as const) {
  test(`a cancellation during candidate reads, ${order}, stays a cancellation`, async (t) => {
    await fixture(async (f) => {
      const { baseline, window, exchange, owned, before } = await candidateWindow(f, "raw", "candidate-cancel");
      const controller = new AbortController();
      const realSnapshot = capture.createPathSnapshot, realCapture = checkpoints.captureReviewAfterCheckpoint;
      let reads = 0, captures = 0;
      t.mock.method(capture, "createPathSnapshot", async (...args: Parameters<typeof realSnapshot>) => {
        reads += 1;
        if (order !== "before the deadline") await sleep(BUDGET_MS + 50);
        try {
          if (order === "before the deadline") controller.abort("escape");
          return await realSnapshot(...args);
        } catch (error) {
          if (order !== "before the deadline") assert.ok(error instanceof ReviewCaptureTimeoutError);
          if (order === "after the deadline") controller.abort("escape");
          throw error;
        }
      });
      t.mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof realCapture>) => {
        captures += 1;
        const result = await realCapture(...args);
        controller.abort("escape");
        return result;
      });
      const session = {};
      const notices: string[] = [];
      const output = await runReview({ cwd: f.root, request: "review", before: baseline, window, evidence: window.evidence, signal: controller.signal,
        config: { ...f.config, reviewCaptureTimeoutMs: BUDGET_MS }, checkpointScope: f.scope,
        evidencePolicy: { ...policy(true, "primary"), session }, notify: (message) => { notices.push(message); } });
      assert.equal(reads, 1);
      assert.equal(captures, order === "while the expired checkpoint settles" ? 1 : 0);
      assert.equal(output.result?.error, "aborted");
      assert.equal(output.evidenceFailure, undefined);
      assert.doesNotMatch(notices.join("\n"), /timed out|fallback|Review disabled/);
      assert.deepEqual(session, {});
      assert.equal(window.baseline, baseline);
      assert.equal(window.activeExchange, exchange);
      assert.deepEqual(await owned(), before);
      assert.equal(await reviewerRuns(f), 0);
    });
  });
}

test("a genuine candidate failure that races a cancellation after the deadline stays visible", async (t) => {
  await fixture(async (f) => {
    const { baseline, window, owned, before } = await candidateWindow(f, "raw", "candidate-genuine");
    const controller = new AbortController();
    t.mock.method(capture, "createPathSnapshot", async () => {
      await sleep(BUDGET_MS + 50);
      controller.abort("escape");
      throw new Error("fixture candidate failure");
    });
    await assert.rejects(runReview({ cwd: f.root, request: "review", before: baseline, window, evidence: window.evidence, signal: controller.signal,
      config: { ...f.config, reviewCaptureTimeoutMs: BUDGET_MS }, checkpointScope: f.scope, evidencePolicy: policy(true, "primary") }),
    /fixture candidate failure/);
    assert.equal(window.baseline, baseline);
    assert.deepEqual(await owned(), before);
    assert.equal(await reviewerRuns(f), 0);
  });
});
