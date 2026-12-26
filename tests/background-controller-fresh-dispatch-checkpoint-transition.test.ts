// Issue #875 regression coverage: a fresh execute dispatch in a workspace whose
// parent review checkpoint changed FORMAT under an already-open review window.
// Both directions are driven through the real `BackgroundExecutionController`
// admission and dispatch path with a synthetic repository and a synthetic
// executor, so no model, credential, or network is used:
//
//   raw -> Git: the window is armed in an empty non-Git workspace, a real local
//     `git clone <fixture> .` runs there, a file is edited, and a fresh execute
//     task is started. Before #875 the pre-task parent guard refused with
//     `raw_checkpoint_failed raw root became a Git repository` and the task
//     failed before its own wave base was captured, so no worker edit ever landed.
//   Git -> lost: the window is armed in a clone, that clone's own `.git` is
//     moved out of the workspace root, a file is edited, and a fresh execute
//     task is started. Before #875 the same guard refused with
//     `not_a_git_repository`, again before wave capture.
//
// In both cases the task must dispatch, its worker must see the pre-dispatch
// parent edit as pre-existing content of its own independent base (never as its
// own change), complete an ordinary subtask review, and land normally — while
// every distinct parent owner and its durable evidence stay exactly as they
// were, with the fresh task made ineligible for the selective parent advance.
// The controls prove the fix is not a broad fallback: an owner this process did
// not arm, broken or foreign Git metadata, a workspace recreated at the armed
// path, and an independently bad owner beside a proven transition all still
// refuse admission before capture, and a normal no-transition fresh landing
// still advances its parent owner exactly as before.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { captureReviewCheckpoint, loadReviewCheckpoint, locallyArmedGitWorkspace, rawReviewCheckpointRecordPath, type ReviewCheckpointDescriptor } from "../src/review-checkpoint";
import { decodeGitCheckpointDescriptor, encodeGitCheckpointDescriptor } from "../src/git-checkpoint";
import { SCRATCH_SUBDIR } from "../src/checkpoint/record";
import {
  BackgroundExecutionController,
  type BackgroundInspection,
  type BackgroundTaskDefinition,
} from "../src/execution/background-controller";
import { removeOwnedExecutionRoot } from "../src/execution/background-group-store";
import { activeExchangeBaseline, beginAgentRun, createState, rememberUserRequest, setReviewWindowCheckpointBaseline, type ReviewBaseline, type ReviewGateState } from "../src/state";
import { isActiveTaskState } from "../src/execution/task-state";
import { readWaveCaptureRecord } from "../src/execution/wave-repository";
import { initGitRepo, waitFor } from "./helpers/background-controller-fixtures";
import { plantDirectoryLink } from "./helpers/directory-link";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";

// #301: raw records live in this disposable agent dir's session namespace.
const AGENT_DIR = disposableAgentDir();
const checkpointScope = testCheckpointScope(AGENT_DIR, "fresh-transition-session");
/** A different live session's scope: its raw owners are foreign to this one. */
const foreignScope = testCheckpointScope(AGENT_DIR, "fresh-transition-foreign");

const EDIT = "from the fixture\nparent edit before dispatch\n";
const GUARD_REFUSAL = /Parent checkpoint guard refused/;
const REVIEW_BUNDLE_RECEIPTS = "owned-review-bundles.jsonl";

/** The live `node:fs/promises` module object the production code calls through,
 * so one awaited step of admission can be observed while it is still pending.
 * The hook is removed again as soon as the wrapped call settles. */
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");

async function withOneShotFsHook<T>(
  method: "open",
  matches: (args: unknown[]) => boolean,
  hook: () => Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  const mutable = fsp as unknown as Record<string, unknown>;
  const original = mutable[method] as (...args: unknown[]) => Promise<unknown>;
  let armed = true;
  mutable[method] = async (...args: unknown[]) => {
    if (armed && matches(args)) { armed = false; await hook(); }
    return original(...args);
  };
  try { return await run(); }
  finally { mutable[method] = original; }
}

function task(title: string, instructions: string): BackgroundTaskDefinition {
  return { title, instructions, acceptanceCriteria: [`${title} marker landed`] };
}

function parentState(): ReviewGateState {
  const state = Object.assign(createState(), { checkpointScope });
  rememberUserRequest(state, "run subtasks while I keep editing the parent workspace");
  beginAgentRun(state);
  return state;
}

async function armWindow(state: ReviewGateState, root: string, prefix: string, scope = checkpointScope): Promise<ReviewCheckpointDescriptor[]> {
  const windowArm = await captureReviewCheckpoint(root, `${prefix}-window`, { scope });
  assert.equal(windowArm.status, "ok", JSON.stringify(windowArm));
  if (windowArm.status !== "ok") throw new Error("window arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArm.value, cwd: root, capturedAt: new Date().toISOString() });
  const exchangeArm = await captureReviewCheckpoint(root, `${prefix}-exchange`, { scope });
  assert.equal(exchangeArm.status, "ok", JSON.stringify(exchangeArm));
  if (exchangeArm.status !== "ok") throw new Error("exchange arm failed");
  // A response exchange can own a different checkpoint from the window: every
  // distinct owner must be validated on its own terms.
  state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeArm.value, cwd: root, capturedAt: new Date().toISOString() };
  return [windowArm.value, exchangeArm.value];
}

function ownerOf(baseline: ReturnType<typeof activeExchangeBaseline>): ReviewCheckpointDescriptor | undefined {
  return baseline?.kind === "checkpoint" ? baseline.descriptor : undefined;
}

/** The executor seam: reports what the file the parent edited looks like inside
 * its own isolated dispatch workspace, and lands a file of its own. */
async function writeExecutor(dir: string, expected: string): Promise<string> {
  const script = join(dir, "fresh-dispatch-executor.cjs");
  await writeFile(script, [
    "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>prompt+=c);",
    "process.stdin.on('end',()=>{",
    "if(prompt.includes('DISPATCH_SEEN')){",
    "let seen='MISSING';try{seen=fs.readFileSync('tracked.txt','utf8');}catch(e){seen='MISSING '+e.code;}",
    // Git may check out the same tracked text as CRLF on native Windows.
    // Compare the full text, ignoring only the line-ending representation.
    `fs.writeFileSync('seen.txt',seen.replace(/\\r\\n/g,'\\n')===${JSON.stringify(expected)}?'MATCH':'MISMATCH '+JSON.stringify(seen));`,
    "}",
    "if(prompt.includes('WRITE_LANDED')){fs.writeFileSync('landed.txt','landed\\n');}",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
    "console.log(JSON.stringify({type:'assistant',text:'completed requested edit'}));});",
  ].join("\n"), "utf8");
  await chmod(script, 0o755);
  return script;
}

/** A passing external subtask reviewer, so an accepted landing is ordinarily
 * reviewed (the configuration in which a parent owner WOULD be advanced). */
function reviewedConfig(script: string): ReviewGateConfig {
  return normalizeConfig({
    enabled: true,
    // The default five seconds has its own tests; a busy machine would only skip
    // the advances asserted here.
    reviewCaptureTimeoutMs: 60_000,
    review: {
      activeReviewers: [{ source: "external", id: "passing" }],
      reviewLandedChanges: true,
    },
    externalAgents: {
      "fresh-dispatch": {
        adapter: "run-as-binary" as const,
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1" as const, args: [script] },
      },
      passing: {
        adapter: "generic-cli",
        command: process.execPath,
        args: [],
        review: {
          args: ["-e", [
            "const fs=require('node:fs');",
            "const root=process.env.PI_REVIEW_GATE_BUNDLE_DIR;",
            "const {dev,ino}=fs.lstatSync(root,{bigint:true});",
            `fs.appendFileSync(${JSON.stringify(join(dirname(script), REVIEW_BUNDLE_RECEIPTS))},JSON.stringify({root,dev:String(dev),ino:String(ino)})+'\\n');`,
            "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok',findings:[]})),100));",
          ].join("\n")],
          timeoutMs: 5000,
        },
      },
    },
    execution: {
      maxWorkers: 1,
      workerResources: { "default": { selection: { source: "external", id: "fresh-dispatch" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

interface Owned { roots: string[]; controller?: BackgroundExecutionController }

async function settled(controller: BackgroundExecutionController, started: BackgroundInspection, taskId: string) {
  await waitFor(() => {
    const record = controller.inspect(started.executionId, taskId).tasks.find((candidate) => candidate.taskId === taskId);
    return record !== undefined && !isActiveTaskState(record.state);
  }, 90_000);
  return controller.inspect(started.executionId, taskId).tasks.find((candidate) => candidate.taskId === taskId)!;
}

function taskText(record: BackgroundInspection["tasks"][number]): string {
  return [record.error, record.summary, ...(record.activity ?? []).map((event) => event.message)].filter(Boolean).join("\n");
}

async function disposable(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function fixtureRepository(): Promise<string> {
  const fixture = await disposable("pi-review-875-fixture-");
  await initGitRepo(fixture, { "tracked.txt": "from the fixture\n" });
  return fixture;
}

function assertOwnedCleanup(owned: Owned): () => Promise<void> {
  return async () => {
    await owned.controller?.shutdown();
    // Shutdown retires successful groups, not pre-capture refusals. This fresh
    // fixture controller owns only its own groups; remember the exact refused
    // roots before detach, never a group with wave or recovery evidence.
    const groups = owned.controller?.list() ?? [];
    const refusedGroups = await Promise.all(groups
      .filter((group) => !group.conflictGate && group.archivedCount === 0 && group.tasks.length > 0
        && group.tasks.every((task) => task.state === "failed" && GUARD_REFUSAL.test(task.error ?? "")
          && task.waveRoot === undefined && task.bundle === undefined && task.result === undefined))
      .map(async ({ root }) => ({ root, identity: await lstat(root, { bigint: true }) })));
    await owned.controller?.detach();
    assert.equal(refusedGroups.length, groups.length, "retain fixture artifacts if shutdown leaves recovery evidence");
    for (const { root, identity } of refusedGroups) {
      const current = await lstat(root, { bigint: true });
      assert.ok(identity.isDirectory() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino
        && await realpath(root) === root, `refusing to remove a replaced fixture execution root: ${root}`);
      await removeOwnedExecutionRoot(root);
    }
    // The synthetic reviewer records the exact external bundle handed to it
    // and its inode, not every directory with the shared temp-file prefix.
    const bundles = new Map<string, { dev: string; ino: string }>();
    for (const root of owned.roots) {
      const contents = await readFile(join(root, REVIEW_BUNDLE_RECEIPTS), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      for (const line of contents.trim().split("\n").filter(Boolean)) {
        const receipt = JSON.parse(line) as { root: string; dev: string; ino: string };
        bundles.set(receipt.root, receipt);
      }
    }
    const temp = await realpath(tmpdir());
    for (const [root, receipt] of bundles) {
      const name = basename(root);
      const refused = `refusing to remove an unverified fixture review bundle: ${root}`;
      // GitHub's Windows TEMP can be an 8.3 spelling of the same directory.
      // Canonicalize only the parent, then check the final entry without
      // following a symlink or trusting the path spelling from the child.
      assert.ok(name.startsWith("pi-review-gate-") && await realpath(dirname(root)) === temp, refused);
      const canonical = join(temp, name);
      const current = await lstat(canonical, { bigint: true });
      assert.ok(current.isDirectory() && String(current.dev) === receipt.dev && String(current.ino) === receipt.ino, refused);
      await rm(canonical, { recursive: true, force: true });
    }
    for (const root of owned.roots) await rm(root, { recursive: true, force: true });
  };
}

/** The file set the subtask reviewer actually saw as worker work: the passing
 * candidate cycle in the retained wave repository, from the wave base commit it
 * was reviewed against to its candidate commit. A pre-dispatch parent edit is
 * part of that captured base, so it must never appear here. */
async function reviewedCandidatePaths(record: BackgroundInspection["tasks"][number]): Promise<string[]> {
  const cycle = record.result?.taskResults[0]?.reviewCycles?.[0];
  assert.ok(cycle, `the accepted landing must carry its reviewed candidate cycle: ${taskText(record)}`);
  assert.equal(cycle!.verdict, "pass", "the asserted cycle is the passing one");
  assert.ok(record.waveRoot, "the task must have a retained wave root");
  const capture = await readWaveCaptureRecord(record.waveRoot!);
  const names = execFileSync("git", ["diff", "--name-only", `${cycle!.baseCommit}..${cycle!.candidateCommit}`], {
    cwd: capture.repositoryPath,
    env: { ...process.env, GIT_DIR: capture.repositoryPath },
    encoding: "utf8",
  });
  return names.trim().split("\n").filter(Boolean);
}

/** Assert the ordinary reviewed landing the task just completed. */
async function assertOrdinaryReviewedLanding(record: BackgroundInspection["tasks"][number], root: string): Promise<void> {
  assert.equal(record.state, "landed", taskText(record));
  assert.doesNotMatch(taskText(record), GUARD_REFUSAL, "a proven same-root transition must not refuse fresh admission");
  assert.ok(record.waveRoot, "the task must reach its own independent wave base capture");
  // The worker read the pre-dispatch parent edit inside its own isolated
  // dispatch workspace, as pre-existing content of its base.
  assert.equal(await readFile(join(root, "seen.txt"), "utf8"), "MATCH",
    "the worker must see the dispatch-time parent edit in its isolated workspace");
  // A real subtask review ran and passed: not a review-disabled success.
  assert.ok((record.reviewStatus?.reviewers ?? []).includes("passing"),
    `the subtask review must have run and passed: ${JSON.stringify(record.reviewStatus)}`);
  assert.equal((record.activity ?? []).filter((event) => /could not be established/.test(event.message)).length, 0,
    "a reviewed accepted landing must not report uncertain review status");
  // The parent's pre-dispatch edit was captured into the task's base; it is not
  // worker work, so it must be absent from the reviewed candidate diff.
  assert.deepEqual(await reviewedCandidatePaths(record), ["seen.txt"],
    "only the worker's own change may appear in the reviewed candidate diff");
}

/** Assert that neither parent owner moved and both are still usable. */
async function assertOwnersIntact(state: ReviewGateState, root: string, owners: ReviewCheckpointDescriptor[]): Promise<void> {
  const windowBaseline = state.reviewWindow?.baseline;
  assert.equal(windowBaseline?.kind, "checkpoint");
  assert.equal(ownerOf(windowBaseline), owners[0], "the window's parent owner must not be replaced or advanced");
  assert.equal(ownerOf(activeExchangeBaseline(state)), owners[1], "the exchange's parent owner must not be replaced or advanced");
  for (const owner of owners) {
    assert.equal((await loadReviewCheckpoint(root, owner, { scope: checkpointScope })).status, "ok",
      "the parent owner's durable evidence must stay intact and loadable");
  }
}

test("#875 raw -> Git: a window cloned into still dispatches, reviews, and lands, and both raw owners keep their evidence", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-raw-git-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-raw-git-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    // The window is armed while the workspace is still empty and non-Git.
    const owners = await armWindow(state, root, "875-raw-window");
    assert.equal(owners[0]!.kind, "raw", "an empty non-Git workspace arms a raw checkpoint");
    // A real local clone into the very workspace the window was armed in.
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(owned.controller, started, started.tasks[0]!.taskId);
    await assertOrdinaryReviewedLanding(record, root);
    await assertOwnersIntact(state, root, owners);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 Git -> lost: a window whose own Git metadata left the root still dispatches, reviews, and lands, and both Git owners survive untouched", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-git-loss-");
    const moved = await disposable("pi-review-875-git-moved-");
    const scripts = await disposable("pi-review-875-git-loss-script-");
    owned.roots.push(root, moved, scripts);
    const fixture = await fixtureRepository();
    owned.roots.push(fixture);
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const state = parentState();
    const armed = await armWindow(state, root, "875-git-window");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const prior = await owned.controller.start([task("ordinary reviewed landing", "WRITE_LANDED")]);
    const priorRecord = await settled(owned.controller, prior, prior.tasks[0]!.taskId);
    assert.equal(priorRecord.state, "landed", taskText(priorRecord));
    assert.deepEqual(await reviewedCandidatePaths(priorRecord), ["landed.txt"]);
    const owners = [ownerOf(state.reviewWindow?.baseline)!, ownerOf(activeExchangeBaseline(state))!];
    for (const [i, owner] of owners.entries()) {
      assert.equal(owner?.kind, "git");
      assert.notEqual(owner, armed[i], "the prior reviewed landing advanced this owner");
      if (owner?.kind === "git") assert.equal(locallyArmedGitWorkspace(owner.checkpoint), undefined,
        "the fresh-dispatch successor does not gain Primary live-arm provenance");
    }
    await assertOwnersIntact(state, root, owners);
    await rename(join(root, ".git"), join(moved, "gitdir"));
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const started = await owned.controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(owned.controller, started, started.tasks[0]!.taskId);
    await assertOrdinaryReviewedLanding(record, root);
    // Neither owner was replaced, advanced, or released. The durable records
    // still sit inside the metadata that moved away: they are unavailable here,
    // never reverified, and never consumed to let the dispatch succeed.
    const windowBaseline = state.reviewWindow?.baseline;
    assert.equal(windowBaseline?.kind, "checkpoint");
    assert.equal(ownerOf(windowBaseline), owners[0], "the window's Git owner must not be replaced or advanced");
    assert.equal(ownerOf(activeExchangeBaseline(state)), owners[1], "the exchange's Git owner must not be replaced or advanced");
    for (const owner of owners) {
      assert.equal(owner.kind, "git");
      if (owner.kind !== "git") continue;
      const recordPath = join(moved, "gitdir", SCRATCH_SUBDIR, owner.checkpoint.windowId, `arm-${owner.checkpoint.armId}`, "record.json");
      assert.ok((await readFile(recordPath).then(() => true, () => false)), `the lost owner's durable record must still exist: ${recordPath}`);
    }
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a normal no-transition fresh landing still advances its raw parent owner", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-no-transition-");
    const scripts = await disposable("pi-review-875-no-transition-script-");
    owned.roots.push(root, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-plain-raw");
    assert.equal(owners[0]!.kind, "raw");
    // No Git ever appears: this is the ordinary case whose behavior is unchanged.
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(owned.controller, started, started.tasks[0]!.taskId);
    await assertOrdinaryReviewedLanding(record, root);
    const advancedOwners = [ownerOf(state.reviewWindow?.baseline)!, ownerOf(activeExchangeBaseline(state))!];
    assert.notEqual(advancedOwners[0], owners[0],
      `an ordinarily reviewed landing in an unchanged workspace must still advance its parent owner: ${taskText(record)}`);
    assert.notEqual(advancedOwners[1], owners[1], "and the exchange owner too");
    const displaced = await disposable("pi-review-875-raw-original-");
    owned.roots.push(displaced);
    await rename(root, join(displaced, "original"));
    await mkdir(root);
    const fixture = await fixtureRepository();
    owned.roots.push(fixture);
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    // The external records still verify for this pathname. They must not
    // transfer live workspace identity to the new directory at that path.
    await assertOwnersIntact(state, root, advancedOwners);
    const startedAfterReplacement = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, startedAfterReplacement, /not the directory this checkpoint was armed in/);
    await assertOwnersIntact(state, root, advancedOwners);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

/** Shared shape of every fail-closed control: refusal before any capture. */
async function assertRefusedBeforeCapture(controller: BackgroundExecutionController, started: BackgroundInspection, expected: RegExp): Promise<void> {
  const record = await settled(controller, started, started.tasks[0]!.taskId);
  assert.equal(record.state, "failed", taskText(record));
  assert.match(taskText(record), GUARD_REFUSAL);
  assert.match(taskText(record), expected);
  assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
}

/** The refusal may carry the long-standing generic raw diagnostic or the more
 * specific transition diagnostic. What these controls prove is that the refusal
 * itself — and its position before any capture — never moved. */
const RAW_REFUSAL = /raw_checkpoint_failed/;

/** The raw owners of a workspace that gained Git are refused in every case that
 * is not a positively proven same-root transition; the exact wording is not the
 * contract, so the controls assert the refusal and its position, not a string. */

test("#875 control: a Git parent owner this process did not arm still refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-git-reload-");
    const moved = await disposable("pi-review-875-git-reload-moved-");
    const scripts = await disposable("pi-review-875-git-reload-script-");
    owned.roots.push(root, moved, scripts);
    await initGitRepo(root, { "tracked.txt": "from the fixture\n" });
    const state = parentState();
    await armWindow(state, root, "875-git-reload");
    await rename(join(root, ".git"), join(moved, "gitdir"));
    // A descriptor reloaded from storage is a different object with no live
    // provenance: it stays unverified, and
    // the transition path must not rescue it.
    const reloaded = (baseline: ReviewBaseline | undefined): Extract<ReviewBaseline, { kind: "checkpoint" }> => {
      if (baseline?.kind !== "checkpoint" || baseline.descriptor.kind !== "git") throw new Error("expected a git checkpoint baseline");
      return { ...baseline, descriptor: { ...baseline.descriptor, checkpoint: decodeGitCheckpointDescriptor(encodeGitCheckpointDescriptor(baseline.descriptor.checkpoint)) } };
    };
    state.reviewWindow!.baseline = reloaded(state.reviewWindow!.baseline);
    state.reviewWindow!.activeExchange!.baseline = reloaded(state.reviewWindow!.activeExchange!.baseline);
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, /not_a_git_repository/);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: damaged Git metadata at a raw owner's root still refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-raw-broken-");
    const scripts = await disposable("pi-review-875-raw-broken-script-");
    owned.roots.push(root, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-raw-broken");
    assert.equal(owners[0]!.kind, "raw");
    // A `.git` entry that is not a usable repository is damage, not a transition.
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "HEAD"), "this is not a HEAD file\n", "utf8");
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, RAW_REFUSAL);
    await assertOwnersIntact(state, root, owners);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a raw owner enclosed by a different Git root still refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const base = await disposable("pi-review-875-raw-enclosing-");
    const root = join(base, "pkg");
    await mkdir(root);
    const scripts = await disposable("pi-review-875-raw-enclosing-script-");
    owned.roots.push(base, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-raw-enclosing");
    assert.equal(owners[0]!.kind, "raw");
    // Git appears ABOVE the workspace: the discovered repository is not this
    // root, so no same-root transition is proven and nothing is re-rooted.
    await initGitRepo(base, {});
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, RAW_REFUSAL);
    await assertOwnersIntact(state, root, owners);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a workspace recreated at the path a raw owner was armed in still refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const base = await disposable("pi-review-875-raw-recreated-");
    const root = join(base, "pkg");
    await mkdir(root);
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-raw-recreated-script-");
    owned.roots.push(base, fixture, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-raw-recreated");
    assert.equal(owners[0]!.kind, "raw");
    // The same canonical path now leads to a different directory holding a
    // perfectly usable same-root repository: path equality alone is not
    // workspace continuity for an owner this process armed.
    await rename(root, join(base, "pkg-away"));
    execFileSync("git", ["clone", fixture, join(base, "pkg")]);
    await writeFile(join(base, "pkg", "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, RAW_REFUSAL);
    await assertOwnersIntact(state, join(base, "pkg"), owners);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a proven transition never masks an independently bad parent owner", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-masked-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-masked-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    const windowArm = await captureReviewCheckpoint(root, "875-masked-window", { scope: checkpointScope });
    assert.equal(windowArm.status, "ok");
    if (windowArm.status !== "ok") throw new Error("arm failed");
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArm.value, cwd: root, capturedAt: new Date().toISOString() });
    // The exchange owner belongs to a different live session: it is bad on its
    // own terms, armed here while the workspace is still non-Git like the
    // window's owner.
    const foreign = await captureReviewCheckpoint(root, "875-masked-exchange", { scope: foreignScope });
    assert.equal(foreign.status, "ok");
    if (foreign.status !== "ok" || foreign.value.kind !== "raw") throw new Error("foreign arm failed");
    state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: foreign.value, cwd: root, capturedAt: new Date().toISOString() };
    // The window's own owner then becomes a proven raw -> Git transition; the
    // exchange owner's independent refusal must still stop admission.
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("refused", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, RAW_REFUSAL);
    // The refusing owner is not replaced, and the transitioning owner is not
    // consumed or advanced by the failed attempt either.
    assert.equal(ownerOf(state.reviewWindow?.baseline), windowArm.value, "the transitioning owner stays exactly as it was");
    assert.equal((await loadReviewCheckpoint(root, windowArm.value, { scope: checkpointScope })).status, "ok");
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a foreign-target fresh dispatch in a transitioned workspace still lands and never touches the parent owners", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-foreign-parent-");
    const fixture = await fixtureRepository();
    const target = await disposable("pi-review-875-foreign-target-");
    const scripts = await disposable("pi-review-875-foreign-script-");
    owned.roots.push(root, fixture, target, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-foreign-parent");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("foreign landing", "WRITE_LANDED")], "execute", target);
    const record = await settled(owned.controller, started, started.tasks[0]!.taskId);
    assert.equal(record.state, "landed", taskText(record));
    assert.doesNotMatch(taskText(record), GUARD_REFUSAL);
    assert.equal(await readFile(join(target, "landed.txt"), "utf8"), "landed\n");
    // A foreign target never checkpoints the parent, transition or not.
    await assertOwnersIntact(state, root, owners);
    assert.equal(await readFile(join(root, "seen.txt"), "utf8").then(() => true, () => false), false,
      "a foreign-target landing must not write into the parent workspace");
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: ambient Git redirects refuse a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const savedWorkTree = process.env.GIT_WORK_TREE;
  try {
    const root = await disposable("pi-review-875-ambient-");
    const foreign = await disposable("pi-review-875-ambient-foreign-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-ambient-script-");
    owned.roots.push(root, foreign, fixture, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-ambient-window");
    assert.equal(owners[0]!.kind, "raw", "an empty non-Git workspace arms a raw checkpoint");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    await initGitRepo(foreign, { "tracked.txt": "foreign\n" });
    // The clone into the armed workspace is genuine, and the checkpoint probes
    // run under a sanitized Git environment, so they keep certifying it. Wave
    // capture does NOT sanitize: it inherits this redirect and would read, and
    // capture, the foreign worktree instead of the certified workspace.
    process.env.GIT_WORK_TREE = foreign;
    const script = await writeExecutor(scripts, EDIT);
    owned.controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    const started = await owned.controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    await assertRefusedBeforeCapture(owned.controller, started, RAW_REFUSAL);
    await assertOwnersIntact(state, root, owners);
  } finally {
    if (savedWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = savedWorkTree;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: owner proofs describing different capture modes refuse fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-mixed-");
    const moved = await disposable("pi-review-875-mixed-moved-");
    const scripts = await disposable("pi-review-875-mixed-script-");
    const cloned = await fixtureRepository();
    const other = await fixtureRepository();
    owned.roots.push(root, moved, scripts, cloned, other);
    const state = parentState();
    // A raw owner armed while the workspace is still empty...
    const rawArm = await captureReviewCheckpoint(root, "875-mixed-raw", { scope: checkpointScope });
    assert.equal(rawArm.status, "ok", JSON.stringify(rawArm));
    if (rawArm.status !== "ok" || rawArm.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(rawArm)}`);
    // ...a real local clone into that workspace...
    execFileSync("git", ["clone", cloned, "."], { cwd: root });
    // ...and a live Git owner armed in the repository that clone produced.
    const gitArm = await captureReviewCheckpoint(root, "875-mixed-git", { scope: checkpointScope });
    assert.equal(gitArm.status, "ok", JSON.stringify(gitArm));
    if (gitArm.status !== "ok") throw new Error("git arm failed");
    // The Git owner is the one checked first; the raw owner is checked second.
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: gitArm.value, cwd: root, capturedAt: new Date().toISOString() });
    state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: rawArm.value, cwd: root, capturedAt: new Date().toISOString() };
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    // The Git owner's own metadata leaves the root, so its before-state is
    // positively proven unavailable — which means the wave must capture a
    // NON-Git workspace.
    await rename(join(root, ".git"), join(moved, "gitdir"));
    // Then, while the raw owner is being verified, a DIFFERENT repository's
    // metadata arrives at the root. The raw owner's Git-gain proof is earned
    // against that replacement, which asserts the opposite capture mode, and the
    // first owner's durable record is not in the repository either.
    const recordPath = rawReviewCheckpointRecordPath(checkpointScope, rawArm.value.root, rawArm.value);
    let installed = false;
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    let started: BackgroundInspection | undefined;
    await withOneShotFsHook("open", (args) => String(args[0]) === recordPath, async () => {
      await rename(join(other, ".git"), join(root, ".git"));
      installed = true;
    }, async () => {
      started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
      return await settled(controller, started, started.tasks[0]!.taskId);
    });
    assert.ok(installed, "the replacement metadata must arrive during the raw owner's verification");
    await assertRefusedBeforeCapture(controller, started!, GUARD_REFUSAL);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a compared owner and a proven Git gain with different capture modes refuse fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-modes-");
    const scripts = await disposable("pi-review-875-modes-script-");
    const other = await fixtureRepository();
    owned.roots.push(root, scripts, other);
    const state = parentState();
    // Both owners are armed while the workspace is still empty and non-Git.
    const windowArm = await captureReviewCheckpoint(root, "875-modes-window", { scope: checkpointScope });
    assert.equal(windowArm.status, "ok", JSON.stringify(windowArm));
    if (windowArm.status !== "ok" || windowArm.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(windowArm)}`);
    const exchangeArm = await captureReviewCheckpoint(root, "875-modes-exchange", { scope: checkpointScope });
    assert.equal(exchangeArm.status, "ok", JSON.stringify(exchangeArm));
    if (exchangeArm.status !== "ok" || exchangeArm.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(exchangeArm)}`);
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArm.value, cwd: root, capturedAt: new Date().toISOString() });
    state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeArm.value, cwd: root, capturedAt: new Date().toISOString() };
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    // The first owner compares a NON-Git workspace; Git metadata then arrives at
    // the root, so the second owner proves a Git GAIN. Neither check used a
    // transition alone, and discarding advancement provenance cannot make two
    // incompatible capture modes into one admission.
    const recordPath = rawReviewCheckpointRecordPath(checkpointScope, exchangeArm.value.root, exchangeArm.value);
    let installed = false;
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    let started: BackgroundInspection | undefined;
    await withOneShotFsHook("open", (args) => String(args[0]) === recordPath, async () => {
      await rename(join(other, ".git"), join(root, ".git"));
      installed = true;
    }, async () => {
      started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
      return await settled(controller, started, started.tasks[0]!.taskId);
    });
    assert.ok(installed, "the metadata must arrive during the second owner's verification");
    await assertRefusedBeforeCapture(controller, started!, GUARD_REFUSAL);
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a same-path replacement arriving as final wave discovery runs refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  // The seam is the discovery call the ledger makes after its owner checks, which
  // is also the read the wave capture itself performs.
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-swapdir-");
    const aside = `${root}-aside`;
    const moved = await disposable("pi-review-875-swapdir-moved-");
    const scripts = await disposable("pi-review-875-swapdir-script-");
    owned.roots.push(root, aside, moved, scripts);
    await initGitRepo(root, { "tracked.txt": "from the fixture\n" });
    const state = parentState();
    const owners = await armWindow(state, root, "875-swapdir-window");
    assert.equal(owners[0]!.kind, "git", "a Git workspace arms Git checkpoints");
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    // Both owners positively prove their metadata left the root: one capture mode
    // throughout, and the mode is non-Git.
    await rename(join(root, ".git"), join(moved, "gitdir"));
    let replaced = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      // Every owner check succeeded against THIS directory. Just as the wave
      // performs its final discovery, a different non-Git directory is moved in
      // at the same path: same path, same mode, different workspace.
      await rename(root, aside);
      await mkdir(root);
      replaced = true;
      return originalDiscovery(cwd, signal);
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(replaced, "the replacement must arrive as final wave discovery runs");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /a different directory now sits at the verified workspace path/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: restoring the moved .git as final wave discovery runs refuses a Git-loss fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-regit-");
    const moved = await disposable("pi-review-875-regit-moved-");
    const scripts = await disposable("pi-review-875-regit-script-");
    owned.roots.push(root, moved, scripts);
    await initGitRepo(root, { "tracked.txt": "from the fixture\n" });
    const state = parentState();
    const arm = await captureReviewCheckpoint(root, "875-regit-window", { scope: checkpointScope });
    assert.equal(arm.status, "ok", JSON.stringify(arm));
    if (arm.status !== "ok" || arm.value.kind !== "git") throw new Error(`git arm failed: ${JSON.stringify(arm)}`);
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: arm.value, cwd: root, capturedAt: new Date().toISOString() });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    await rename(join(root, ".git"), join(moved, "gitdir"));
    let restored = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      const result = await originalDiscovery(cwd, signal);
      // Discovery has already reported a non-Git workspace. Put that SAME fixture
      // metadata back before its result reaches the ledger: the workspace path and
      // inode are unchanged, but the workspace is a repository again for the
      // independent capture that follows. Once only — capture discovers again later.
      if (!restored) {
        await rename(join(moved, "gitdir"), join(root, ".git"));
        restored = true;
      }
      return result;
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(restored, "the fixture-owned .git must return as final wave discovery runs");
    assert.equal(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim(),
      (await realpath(root)).split(sep).join("/"), "the mutation landed: the workspace is a repository again");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /Git absence no longer holds at the verified workspace/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: moving the checked-out branch target as final wave discovery runs refuses a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-refdisc-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-refdisc-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-refdisc-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    // Another valid commit, made without moving any ref or touching the worktree.
    const gitConfig = ["-c", "user.email=test@example.com", "-c", "user.name=Test"];
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();
    const other = execFileSync("git", [...gitConfig, "commit-tree", tree, "-m", "another valid commit"], { cwd: root, encoding: "utf8" }).trim();
    const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const refPath = join(root, ".git", "refs", "heads", ...branch.split("/"));
    const verifiedCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const headText = await readFile(join(root, ".git", "HEAD"), "utf8");
    const indexBytes = await readFile(join(root, ".git", "index"));
    let retargeted = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      const result = await originalDiscovery(cwd, signal);
      // Discovery has resolved HEAD. Move ONLY the checked-out branch's loose ref:
      // `HEAD` itself, the index, and every bound directory and file stamp stay
      // byte-identical, and the effective commit changes underneath the proof.
      await writeFile(refPath, `${other}\n`, "utf8");
      retargeted = true;
      return result;
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(retargeted, "the branch target must move as final wave discovery runs");
    assert.equal(execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, encoding: "utf8" }).trim(), other,
      "the effective HEAD moved to a commit the Git integrity probe never checked");
    assert.equal(await readFile(join(root, ".git", "HEAD"), "utf8"), headText, "HEAD itself was not touched");
    assert.deepEqual(await readFile(join(root, ".git", "index")), indexBytes, "the index was not touched");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /verified Git metadata changed before admission completed/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: deleting the first raw owner's record during the second owner's proof refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-tworaw-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-tworaw-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    // Two distinct raw owners in one non-Git workspace. Each proves its own
    // same-root Git gain, so NEITHER produces a provenance entry: an admission
    // that re-checked only the owners with entries would see nothing at all.
    const owners = await armWindow(state, root, "875-tworaw");
    assert.deepEqual(owners.map((owner) => owner.kind), ["raw", "raw"]);
    const [firstOwner, secondOwner] = owners as Extract<ReviewCheckpointDescriptor, { kind: "raw" }>[];
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const firstRecord = rawReviewCheckpointRecordPath(checkpointScope, firstOwner!.root, firstOwner!);
    const secondRecord = rawReviewCheckpointRecordPath(checkpointScope, secondOwner!.root, secondOwner!);
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    let deleted = false;
    // Admission continues after `start()` returns, so the seam spans the task:
    // the first open of the SECOND owner's record is inside its own proof, after
    // the first owner was already verified.
    const mutable = fsp as unknown as Record<string, unknown>;
    const originalOpen = mutable.open as (...args: unknown[]) => Promise<unknown>;
    mutable.open = async (...args: unknown[]) => {
      if (!deleted && String(args[0]) === secondRecord) {
        deleted = true;
        // Only the first owner's own record leaves. Its proof, the second owner's
        // proof, the workspace directory, and all Git metadata stay untouched.
        await unlink(firstRecord);
      }
      return originalOpen(...args);
    };
    let record;
    try {
      const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
      record = await settled(controller, started, started.tasks[0]!.taskId);
    } finally {
      mutable.open = originalOpen;
    }
    assert.ok(deleted, `the deletion must arrive during the second owner's first proof; record: ${taskText(record!)}`);
    assert.equal(record!.state, "failed", taskText(record!));
    assert.match(taskText(record!), GUARD_REFUSAL);
    assert.match(taskText(record!), RAW_REFUSAL);
    assert.match(taskText(record!), /record missing/,
      "the first owner's record is gone: its own proven transition cannot vouch for it");
    assert.equal(record!.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: split-index backing-file damage arriving as final wave discovery runs refuses a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-split-");
    const fixture = await disposable("pi-review-875-split-fixture-");
    const scripts = await disposable("pi-review-875-split-script-");
    owned.roots.push(root, fixture, scripts);
    // Enough entries that a split index really keeps them in its backing file.
    const entries: Record<string, string> = { "tracked.txt": "from the fixture\n" };
    for (let i = 0; i < 20; i += 1) entries[`entry-${i}.txt`] = `content ${i}\n`;
    await initGitRepo(fixture, entries);
    const state = parentState();
    const owners = await armWindow(state, root, "875-split-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    execFileSync("git", ["update-index", "--split-index"], { cwd: root });
    const backingNames = (await readdir(join(root, ".git"))).filter((name) => /^sharedindex\.[0-9a-f]{40}$/.test(name));
    assert.equal(backingNames.length, 1, "the workspace index must be a split index with one backing file");
    const backing = join(root, ".git", backingNames[0]!);
    const primaryIndex = await readFile(join(root, ".git", "index"));
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    let damaged = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      // Rewrite ONLY the backing file, in place: the primary index, HEAD, and
      // every directory identity stay exactly as the raw-gain proof bound them,
      // and discovery itself never reads the index.
      await writeFile(backing, "not a shared index\n", "utf8");
      damaged = true;
      return originalDiscovery(cwd, signal);
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(damaged, "the damage must arrive as final wave discovery runs");
    assert.deepEqual(await readFile(join(root, ".git", "index")), primaryIndex,
      "only the backing file changed: the primary index is byte-identical");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /verified Git metadata changed before admission completed/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

/** The wave's own tree listing: the paths the live source considers part of HEAD. */
function listHeadPaths(root: string): string[] {
  return execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" })
    .trim().split("\n").filter((line) => line !== "");
}

/** Give the source a REPLACEMENT view of HEAD: a valid replacement commit whose
 * tree adds `file` to HEAD's own tree, installed as a loose
 * `refs/replace/<head>` ref. `HEAD^{commit}` keeps printing the original object
 * ID, and the replacement commit and tree are fully readable — the problem is
 * that wave capture seeds its private base from a bare clone, which carries no
 * replacement refs at all. */
async function installReplacementView(root: string, scratch: string, file: string, content: string): Promise<string> {
  const headCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: content, encoding: "utf8" }).trim();
  const indexFile = join(scratch, "replacement-index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  execFileSync("git", ["read-tree", "HEAD"], { cwd: root, env });
  execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], { cwd: root, env });
  const tree = execFileSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" }).trim();
  await unlink(indexFile);
  const replacement = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
    cwd: root,
    encoding: "utf8",
    input: `tree ${tree}\nauthor prg875 <prg875@example.invalid> 1700000000 +0000\ncommitter prg875 <prg875@example.invalid> 1700000000 +0000\n\nreplacement view\n`,
  }).trim();
  await mkdir(join(root, ".git", "refs", "replace"), { recursive: true });
  await writeFile(join(root, ".git", "refs", "replace", headCommit), `${replacement}\n`, "utf8");
  return headCommit;
}

test("#875 control: a replacement view the private wave base cannot reproduce refuses a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-repl-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-repl-script-");
    const bare = await disposable("pi-review-875-repl-bare-");
    owned.roots.push(root, fixture, scripts, bare);
    const state = parentState();
    const owners = await armWindow(state, root, "875-repl-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const headCommit = await installReplacementView(root, scripts, "replaced-only.txt", "only under the replacement view\n");
    // Nothing about this view is broken: HEAD still names the very same commit,
    // and the source lists the replacement tree's extra file…
    assert.equal(execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, encoding: "utf8" }).trim(), headCommit);
    assert.ok(listHeadPaths(root).includes("replaced-only.txt"),
      "the live source's HEAD view contains the replacement tree's file");
    // …while the private bare clone wave capture seeds its base from does not.
    execFileSync("git", ["clone", "--bare", "-q", root, bare]);
    assert.ok(!listHeadPaths(bare).includes("replaced-only.txt"),
      "a bare clone carries no replacement refs, so its HEAD view differs");
    assert.deepEqual(execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/replace"], { cwd: bare, encoding: "utf8" }).trim(), "",
      "the private base has no replacement ref to honor");
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /Git replacement refs prevent verifying the wave capture object view/,
      "a readable replacement view is still one this path cannot reproduce");
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a replacement ref installed as final wave discovery runs refuses a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-repldisc-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-repldisc-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-repldisc-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    let installed = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      const result = await originalDiscovery(cwd, signal);
      // Discovery has already resolved the commit ID. Installing the replacement
      // ref here changes the object view the wave will read while leaving that
      // ID, the commit itself, and every stat stamp untouched.
      await installReplacementView(root, scripts, "replaced-only.txt", "only under the replacement view\n");
      installed = true;
      return result;
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(installed, "the replacement ref must be installed as final wave discovery runs");
    assert.ok(listHeadPaths(root).includes("replaced-only.txt"), "the replacement view is in effect");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /verified Git metadata changed before admission completed/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: a replacement spliced in right after a Git-loss proof refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  // The seam is the proof-to-ledger handoff: the classifier has just returned
  // `true` and the ledger has not read the filesystem again.
  const transitionModule = require("../src/review-checkpoint-transition") as typeof import("../src/review-checkpoint-transition");
  const originalProof = transitionModule.isProvenLostLiveArmedGitCheckpoint;
  try {
    const root = await disposable("pi-review-875-handoff-");
    const aside = `${root}-aside`;
    const moved = await disposable("pi-review-875-handoff-moved-");
    const scripts = await disposable("pi-review-875-handoff-script-");
    owned.roots.push(root, aside, moved, scripts);
    await initGitRepo(root, { "tracked.txt": "from the fixture\n" });
    const state = parentState();
    // ONE distinct owner, so the handoff is the only thing between its proof and
    // the ledger's next observation.
    const arm = await captureReviewCheckpoint(root, "875-handoff-window", { scope: checkpointScope });
    assert.equal(arm.status, "ok", JSON.stringify(arm));
    if (arm.status !== "ok" || arm.value.kind !== "git") throw new Error(`git arm failed: ${JSON.stringify(arm)}`);
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: arm.value, cwd: root, capturedAt: new Date().toISOString() });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    await rename(join(root, ".git"), join(moved, "gitdir"));
    let replaced = false;
    const proof = async (...args: Parameters<typeof originalProof>): Promise<boolean> => {
      const proven = await originalProof(...args);
      if (proven) {
        // The proof earned its classification against THIS directory. Before the
        // ledger looks again, another non-Git directory takes its exact path.
        await rename(root, aside);
        await mkdir(root);
        replaced = true;
      }
      return proven;
    };
    (transitionModule as unknown as Record<string, unknown>).isProvenLostLiveArmedGitCheckpoint = proof;
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(replaced, "the replacement must arrive between the proof and the ledger's next filesystem read");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /a different directory now sits at the verified workspace path/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (transitionModule as unknown as Record<string, unknown>).isProvenLostLiveArmedGitCheckpoint = originalProof;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: index damage arriving as final wave discovery runs refuses a raw-to-Git fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const root = await disposable("pi-review-875-indexdisc-");
    const fixture = await fixtureRepository();
    const scripts = await disposable("pi-review-875-indexdisc-script-");
    owned.roots.push(root, fixture, scripts);
    const state = parentState();
    const owners = await armWindow(state, root, "875-indexdisc-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    await writeFile(join(root, "tracked.txt"), EDIT, "utf8");
    const index = join(root, ".git", "index");
    let damaged = false;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      // Discovery resolves HEAD; it never reads the index. Damage the index the
      // raw-gain proof bound, in place, as that final awaited read runs.
      await writeFile(index, "not an index\n", "utf8");
      damaged = true;
      return originalDiscovery(cwd, signal);
    };
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(damaged, "the damage must arrive as final wave discovery runs");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /verified Git metadata changed before admission completed/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: replacing the compared Git owner's metadata mid-proof refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  try {
    const root = await disposable("pi-review-875-swap-");
    const fixture = await fixtureRepository();
    const replacement = await disposable("pi-review-875-swap-replacement-");
    const scripts = await disposable("pi-review-875-swap-script-");
    owned.roots.push(root, fixture, replacement, scripts);
    const moved = await disposable("pi-review-875-swap-moved-");
    owned.roots.push(moved);
    const displacedGit = join(moved, "gitdir");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const state = parentState();
    // The compared Git owner is armed first, so its check runs before the raw
    // owner's transition proof that follows it.
    const gitArm = await captureReviewCheckpoint(root, "875-swap-window", { scope: checkpointScope });
    assert.equal(gitArm.status, "ok", JSON.stringify(gitArm));
    if (gitArm.status !== "ok" || gitArm.value.kind !== "git") throw new Error(`git arm failed: ${JSON.stringify(gitArm)}`);
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: gitArm.value, cwd: root, capturedAt: new Date().toISOString() });
    await rename(join(root, ".git"), displacedGit);
    const rawArm = await captureReviewCheckpoint(root, "875-swap-raw", { scope: checkpointScope });
    assert.equal(rawArm.status, "ok", JSON.stringify(rawArm));
    if (rawArm.status !== "ok" || rawArm.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(rawArm)}`);
    // A response exchange can own a different checkpoint from the window.
    state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: rawArm.value, cwd: root, capturedAt: new Date().toISOString() };
    // Git returns to the root the raw window was armed in, so that owner proves
    // a same-root gain while the Git owner stays loadable.
    await rename(displacedGit, join(root, ".git"));
    // A second clone of the same fixture: the same HEAD and top level, and no
    // parent checkpoint record anywhere inside it.
    execFileSync("git", ["clone", fixture, "."], { cwd: replacement });
    const rawRecord = rawReviewCheckpointRecordPath(checkpointScope, rawArm.value.root, rawArm.value);
    let swapped = false;
    const script = await writeExecutor(scripts, EDIT);
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => root, pi: {} });
    owned.controller = controller;
    // Admission continues after `start()` returns, so the seam stays installed
    // across the whole task: the first open of THIS raw owner's record is the
    // moment after the Git owner was compared and while its proof is awaited.
    const mutable = fsp as unknown as Record<string, unknown>;
    const originalOpen = mutable.open as (...args: unknown[]) => Promise<unknown>;
    mutable.open = async (...args: unknown[]) => {
      if (!swapped && String(args[0]) === rawRecord) {
        swapped = true;
        // Swap in the other clone's metadata: the workspace directory, its
        // inode, the reported top level, and HEAD all stay exactly as they were.
        await rename(join(root, ".git"), displacedGit);
        await rename(join(replacement, ".git"), join(root, ".git"));
      }
      return originalOpen(...args);
    };
    let record;
    try {
      const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
      record = await settled(controller, started, started.tasks[0]!.taskId);
    } finally {
      mutable.open = originalOpen;
    }
    assert.ok(swapped, `the metadata swap must arrive while the raw owner's proof runs; record: ${taskText(record!)}`);
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /checkpoint_data_missing/,
      "the replacement clone carries the same HEAD but not the compared owner's checkpoint");
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    await assertOwnedCleanup(owned)();
  }
});

test("#875 control: an ancestor retargeted as final wave discovery runs refuses fresh admission before capture", async () => {
  const owned: Owned = { roots: [] };
  const waveModule = require("../src/execution/wave-repository") as typeof import("../src/execution/wave-repository");
  const originalDiscovery = waveModule.discoverWaveSource;
  try {
    const base = await disposable("pi-review-875-anc-");
    const real = join(base, "real");
    const ws = join(real, "ws");
    const alt = join(base, "alt");
    const altWs = join(alt, "ws");
    const scripts = await disposable("pi-review-875-anc-script-");
    const fixture = await fixtureRepository();
    owned.roots.push(base, fixture, scripts);
    await mkdir(ws, { recursive: true });
    await mkdir(altWs, { recursive: true });
    await writeFile(join(altWs, "elsewhere.txt"), "elsewhere\n", "utf8");
    const alias = join(base, "alias");
    await plantDirectoryLink(real, alias);
    const state = parentState();
    // A proven Git GAIN: this admission has no proven-absent Git owner, so the
    // strict absence recheck does not apply and this control keeps proving the
    // source-path re-resolution specifically.
    const owners = await armWindow(state, ws, "875-anc-window");
    assert.equal(owners[0]!.kind, "raw");
    execFileSync("git", ["clone", fixture, "."], { cwd: ws });
    await writeFile(join(ws, "tracked.txt"), EDIT, "utf8");
    let retargeted = false;
    const script = await writeExecutor(scripts, EDIT);
    // The default execution target keeps the caller's own spelling of the path.
    const controller = new BackgroundExecutionController({ config: reviewedConfig(script), state, cwd: () => join(alias, "ws"), pi: {} });
    owned.controller = controller;
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = async (cwd: string, signal?: AbortSignal) => {
      const result = await originalDiscovery(cwd, signal);
      // Discovery has resolved that spelling. Move the ancestor onto a different
      // non-Git workspace while the rest of admission runs: the proven directory
      // sits untouched and passes an inode-only check, while an independent read
      // of the same spelling now lands in the replacement workspace.
      await unlink(alias);
      await plantDirectoryLink(alt, alias);
      retargeted = true;
      return result;
    };
    const started = await controller.start([task("sees the dispatch edit", "DISPATCH_SEEN")]);
    const record = await settled(controller, started, started.tasks[0]!.taskId);
    assert.ok(retargeted, "the ancestor must be retargeted as final wave discovery runs");
    assert.equal(record.state, "failed", taskText(record));
    assert.match(taskText(record), GUARD_REFUSAL);
    assert.match(taskText(record), /a different directory now sits at the verified workspace path/);
    assert.equal(record.waveRoot, undefined, "a refused admission never captures a worker base");
  } finally {
    (waveModule as unknown as Record<string, unknown>).discoverWaveSource = originalDiscovery;
    await assertOwnedCleanup(owned)();
  }
});
