import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import * as capture from "../src/capture";
import * as executorAdapters from "../src/execution/adapters/factory";
import { normalizeConfig, resolvedExecutorPool } from "../src/config";
import { readObservedToolEvidence } from "../src/execution/observed-evidence";
import { readReviewerEvidence } from "./reviewer-evidence";
const MAX_OBSERVED_TOOL_EVENTS = 200; // Former retention boundary, not a production limit.
import { runInplaceLifecycle, type InPlaceLifecycleInput, type InPlaceLifecycleResult } from "../src/execution/inplace-worker";
import { setDurableWriteFaultInjectionForTesting } from "../src/execution/durable-write";
import { buildInPlaceCompletionLines, inPlaceReviewDisposition } from "../src/execution/inplace-task-lifecycle";
import { inPlaceEvidenceFailureReason } from "../src/execution/inplace/evidence-failure";
import { ReviewEvidenceCaptureFailure, TOOL_ONLY_HISTORY_NOTICE } from "../src/review-evidence";
import type { ExecutorAdapter, ExecutorRequest } from "../src/execution/types";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { createState } from "../src/state";
import { runReview } from "../src/review";

const scriptContent = "#!/bin/sh\nprintf 'actual retained SCRIPT body 303'\\n\n";
const sandboxEnvironment = ["HOME", "TMPDIR", "TMP", "TEMP", "PI_CODING_AGENT_DIR", "GIT_CEILING_DIRECTORIES"] as const;

/** One positively owned allocation contains fixtures AND separately allocated
 * retained bundles/controller recovery roots. Never sweep the shared temp dir. */
async function allocateSandbox(afterSetup?: (root: string) => Promise<void>) {
  const base = resolve(".tmp");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "inplace-tool-303-"));
  const prior = sandboxEnvironment.map((key) => [key, process.env[key]] as const);
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  };
  try {
    const home = join(root, "home"), tmp = join(root, "tmp"), agent = join(root, "agent");
    await mkdir(home); await mkdir(tmp); await mkdir(agent);
    process.env.HOME = home;
    process.env.TMPDIR = tmp; process.env.TMP = tmp; process.env.TEMP = tmp;
    process.env.PI_CODING_AGENT_DIR = agent;
    process.env.GIT_CEILING_DIRECTORIES = root;
    await afterSetup?.(root);
    return { root, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
type Sandbox = Awaited<ReturnType<typeof allocateSandbox>>;
const sandboxes = new WeakMap<TestContext, Sandbox>();

async function fixture(t: TestContext, options: { toolOnly?: boolean; fallback?: boolean; verdicts?: string[]; opaque?: boolean } = {}, owned?: Sandbox) {
  let sandbox = owned ?? sandboxes.get(t);
  if (!sandbox) {
    sandbox = await allocateSandbox();
    sandboxes.set(t, sandbox);
    const allocated = sandbox;
    // Controller finally blocks settle children before this hook removes artifacts.
    t.after(() => allocated.dispose());
  }
  const root = await mkdtemp(join(sandbox.root, "fixture-"));
  const workspaceRoot = join(root, "workspace"), artifactDir = join(root, "artifacts"), prompts = join(root, "prompts.jsonl");
  await mkdir(workspaceRoot); await mkdir(artifactDir);
  await writeFile(join(workspaceRoot, "SCRIPT"), "old script\n");
  const reviewer = `const fs=require('node:fs');let p='';process.stdin.on('data',c=>p+=c);process.stdin.on('end',()=>{const f=${JSON.stringify(prompts)};const n=fs.existsSync(f)?fs.readFileSync(f,'utf8').trim().split('\\n').length:0;fs.appendFileSync(f,JSON.stringify(p)+'\\n');process.stdout.write(JSON.stringify({verdict:(${JSON.stringify(options.verdicts ?? ["pass"])})[n]||'pass',summary:'real reviewer fixture',findings:[]}));});`;
  const liveToolOnly = !(options.toolOnly ?? true); // Deliberately opposite the captured task policy in every scope.
  const config = normalizeConfig({ enabled: true, retainBundles: "always", maxCorrectionCycles: 4,
    review: { primaryReviewers: [{ source: "external", id: "reviewer" }], subtaskReviewers: [{ source: "external", id: "reviewer" }],
      evidence: { primaryToolOnly: liveToolOnly, worktreeToolOnly: liveToolOnly, inplaceToolOnly: liveToolOnly, snapshotFailureFallback: !(options.fallback ?? false) } },
    externalAgents: {
      reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e", reviewer], timeoutMs: 10000 } },
      executor: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" } },
    }, execution: { workerResources: { worker: { selection: { source: "external", id: "executor" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "worker" }], research: [] }, retryPolicy: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxSameIncidentRepeats: 0 } },
  });
  const warnings: string[] = [];
  const requests: string[] = [];
  let turn = 0;
  let action: (request: ExecutorRequest, turn: number) => Promise<void> = async (request, n) => {
    await writeFile(join(workspaceRoot, `REPORT-${n}`), "independent report writer\n");
    if (n === 1) await edit(request, scriptContent);
  };
  async function edit(request: ExecutorRequest, body: string) {
    const toolInput = { path: join(workspaceRoot, "SCRIPT"), content: body };
    await request.onToolObservation?.({ stage: "start", toolName: "write", toolInput });
    await writeFile(join(workspaceRoot, "SCRIPT"), body);
    await request.onToolObservation?.({ stage: "end", toolName: "write", toolInput, result: "written", isError: false });
  }
  const kind = options.opaque ? "run-as-binary" : "pi-model";
  const adapter: ExecutorAdapter = { kind, toolEventObservability: options.opaque
    ? { mode: "unavailable", description: "opaque test protocol forwards no tool calls" }
    : { mode: "structured", description: "bounded test observations" },
    async run(request) {
      requests.push(request.prompt); await action(request, ++turn);
      return { text: `Worker claim turn ${turn}`, session: { adapter: kind, id: "session" }, stdoutPath: "", stderrPath: "", code: 0, timedOut: false, aborted: false };
    },
  };
  const input: InPlaceLifecycleInput = { taskId: "tool-evidence-303", workspaceRoot, artifactDir, config,
    task: { title: "SCRIPT task", instructions: "Change SCRIPT; REPORT files are independent writer output.", acceptanceCriteria: ["SCRIPT is changed"],
      reviewEvidencePolicy: { toolOnly: options.toolOnly ?? true, snapshotFailureFallback: options.fallback ?? false, scope: "inplace" } },
    executorAssignment: { entry: resolvedExecutorPool(config)[0]!, priority: 0 }, adapterFactory: () => adapter,
    onEvidenceWarning: (message) => { warnings.push(message); },
  };
  return { root, sandbox, workspaceRoot, artifactDir, prompts, input, warnings, requests, edit,
    setAction(next: typeof action) { action = next; },
    async captured() { return existsSync(prompts) ? (await readFile(prompts, "utf8")).trim().split("\n").map((p) => JSON.parse(p) as string) : []; },
  };
}

async function assertContent(result: InPlaceLifecycleResult, marker = "actual retained SCRIPT body 303") {
  const output = result.reviewCycles[0]!.reviewOutput;
  for (const file of ["evidence.json", "evidence.md"]) {
    const body = file === "evidence.json" ? JSON.stringify(readReviewerEvidence(output.invocationDir!))
      : await readFile(join(output.invocationDir!, file), "utf8");
    assert.ok(body.includes(marker), `${file} retains actual SCRIPT content`);
    assert.ok(!body.includes("independent report writer"), `${file} does not turn unrelated REPORT content into evidence`);
  }
}

test("owned scratch restores environment and removes failed setup and retained reviewer bundles", async (t) => {
  const before = sandboxEnvironment.map((key) => process.env[key]);
  let failedRoot: string | undefined;
  await assert.rejects(allocateSandbox(async (root) => { failedRoot = root; throw new Error("setup fault after allocation"); }), /setup fault/);
  assert.ok(failedRoot);
  assert.equal(existsSync(failedRoot), false);
  assert.deepEqual(sandboxEnvironment.map((key) => process.env[key]), before);
  for (const verdict of ["pass", "error"]) {
    const owned = await allocateSandbox();
    let bundle: string | undefined;
    try {
      const f = await fixture(t, { verdicts: [verdict] }, owned);
      const result = await runInplaceLifecycle(f.input);
      assert.equal(result.status, verdict === "pass" ? "reviewed" : "review_error");
      bundle = result.reviewCycles[0]!.reviewOutput.bundleDir;
      assert.ok(bundle && existsSync(bundle));
      const rel = relative(owned.root, bundle);
      assert.ok(!isAbsolute(rel) && !rel.startsWith(".."), "retained reviewer bundle lives inside the owned scratch root");
    } finally { await owned.dispose(); }
    assert.equal(existsSync(owned.root), false);
    assert.ok(bundle && !existsSync(bundle));
    assert.deepEqual(sandboxEnvironment.map((key) => process.env[key]), before);
  }
});

test("production tool-only InPlace omits every whole-root snapshot and retains SCRIPT in actual reviewer channels; REPORT confirmation does not churn", async (t) => {
  const f = await fixture(t);
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { captures++; throw new Error("whole-root capture forbidden"); });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(captures, 0); assert.equal(result.baseline.mode, "tool"); assert.equal(result.baseline.snapshot, undefined);
  assert.equal(result.reviewCycles.length, 1); assert.equal(f.requests.length, 2);
  assert.equal(result.evidenceMethod, "tool-only");
  const basis = JSON.parse(await readFile(join(f.artifactDir, "baseline.json"), "utf8"));
  assert.equal(basis.mode, "tool"); assert.equal(basis.files, undefined);
  await assertContent(result);
  assert.ok((await f.captured())[0]!.includes("actual retained SCRIPT body 303"));
  assert.ok(buildInPlaceCompletionLines(result).join("\n").includes("not snapshot-captured"));
});

test("same-path observed SCRIPT rewrite requires a new review even after the bounded ledger fills", async (t) => {
  const f = await fixture(t);
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("forbidden"); });
  f.setAction(async (request, n) => {
    if (n === 1) {
      await f.edit(request, scriptContent);
      for (let i = 0; i < MAX_OBSERVED_TOOL_EVENTS + 2; i++) await request.onToolObservation?.({ stage: "start", toolName: "read", toolInput: {} });
    }
    if (n === 2) await f.edit(request, "new SCRIPT after first pass\n");
    await writeFile(join(f.workspaceRoot, `REPORT-${n}`), "independent");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 2);
  assert.ok(result.reviewCycles[1]!.toolObservationRevision! > result.reviewCycles[0]!.toolObservationRevision!);
  assert.ok((await f.captured())[1]!.includes("new SCRIPT after first pass"), "new same-path content reaches the second reviewer despite event retention overflow");
});

test("path-free shell confirmation retains observations but cannot attribute recaptured old candidates to a new review", async (t) => {
  const f = await fixture(t);
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("tool-only whole-root capture forbidden"); });
  const code = "require('fs').writeFileSync('SCRIPT','changed by path-free command')";
  const command = `node -e ${JSON.stringify(code)}`;
  f.setAction(async (request, n) => {
    if (n === 1) await f.edit(request, scriptContent);
    if (n === 2) {
      await request.onToolObservation?.({ stage: "start", toolName: "bash", toolInput: { command } });
      execFileSync(process.execPath, ["-e", code], { cwd: f.workspaceRoot, timeout: 5000 });
      await request.onToolObservation?.({ stage: "end", toolName: "bash", toolInput: { command }, result: "completed" });
    }
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 1);
  assert.equal((await f.captured()).length, 1, "the path-free call/result does not establish a fresh originating mutation candidate");
  assert.match(result.summary, /Later unattributed changes are NOT approved/);
  assert.match(result.summary, /missing, unsupported or incomplete observations are not proof/);
  const evidence = JSON.parse(await readFile(join(f.artifactDir, "observed-tool-evidence.json"), "utf8"));
  assert.ok(evidence.candidates.some((candidate: { afterSnapshot?: { content?: string } }) => candidate.afterSnapshot?.content === "changed by path-free command"), "retained observations remain available without a fabricated follow-up approval");
});

test("known read-only confirmation observations alone do not churn a tool-only pass", async (t) => {
  const f = await fixture(t);
  f.setAction(async (request, n) => {
    if (n === 1) await f.edit(request, scriptContent);
    else await request.onToolObservation?.({ stage: "end", toolName: "read", toolInput: { path: "SCRIPT" }, result: scriptContent });
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 1);
});

test("read-only confirmation calls after the bounded ledger fills do not rearm review", async (t) => {
  const f = await fixture(t);
  f.setAction(async (request, n) => {
    if (n === 1) {
      await f.edit(request, scriptContent);
      for (let i = 0; i < MAX_OBSERVED_TOOL_EVENTS + 2; i++) await request.onToolObservation?.({ stage: "start", toolName: "read", toolInput: {} });
    } else {
      for (let i = 0; i < 3; i++) await request.onToolObservation?.({ stage: "end", toolName: "read", toolInput: { path: "SCRIPT" }, result: scriptContent });
    }
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 1);
  assert.equal((await f.captured()).length, 1);
  assert.equal(f.requests.length, 2, "bounded: one pass response, no confirmation loop");
  assert.equal(result.toolObservationsTruncated, false, "all observations are retained");
});

test("read-only confirmation calls that first cross the retention limit after a pass do not rearm review", async (t) => {
  for (const toolOnly of [true, false]) {
    for (const activity of ["reads", "reads+drift", "reads+write"] as const) {
      const label = `${toolOnly ? "tool" : "snapshot"} ${activity}`;
      // #754: truncation and reads never rearm; a positive write that changes
      // its target does in both modes. #316: inside the same passing-review
      // response a delta alone (here sibling drift) never arms, in either mode.
      const rereview = activity === "reads+write";
      const f = await fixture(t, { toolOnly });
      f.setAction(async (request, n) => {
        if (n === 1) await f.edit(request, scriptContent);
        if (n === 2) {
          if (activity === "reads+drift") await writeFile(join(f.workspaceRoot, "REPORT"), "independent report writer\n");
          for (let i = 0; i < MAX_OBSERVED_TOOL_EVENTS + 2; i++) await request.onToolObservation?.({ stage: "end", toolName: "read", toolInput: { path: "SCRIPT" }, result: scriptContent });
          if (activity === "reads+write") await f.edit(request, "rewritten after overflow\n");
        }
      });
      const result = await runInplaceLifecycle(f.input);
      assert.equal(result.status, "reviewed", `${label}: ${result.error}`);
      assert.equal(result.toolObservationsTruncated, false, `${label}: all observations are retained`);
      assert.equal(result.reviewCycles.length, rereview ? 2 : 1, label);
      assert.equal((await f.captured()).length, rereview ? 2 : 1, `${label}: exact reviewer invocations`);
      assert.equal(f.requests.length, rereview ? 3 : 2, `${label}: bounded executor turns, no post-pass spam`);
      const finalNotice = result.automaticReviewNotArmed ?? "";
      if (rereview) assert.match(finalNotice, /final pass-response turn made no tool calls/, label);
      else if (!toolOnly && activity === "reads+drift") assert.match(finalNotice, /Later unattributed changes are NOT approved/, label);
      else assert.match(finalNotice, /reads and unclassified calls do not qualify/, label);
    }
  }
});

test("the last review boundary survives a needs_changes pause; an unverifiable boundary is disclosed but is not a qualifying call", async (t) => {
  const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes", "pass"] });
  f.setAction(async (request, n) => {
    if (n === 1 || n === 6) await f.edit(request, `${scriptContent}# turn ${n}\n`);
    if (n === 2 || n === 4 || n === 5) await writeFile(join(f.workspaceRoot, "SCRIPT"), `unobserved continuation ${n}\n`);
    if (n === 3) await writeFile(join(f.workspaceRoot, "SCRIPT"), "old script\n"); // launch contents, unobserved
  });
  const capped = { ...f.input, maxCorrectionCycles: 0 };
  const paused = await runInplaceLifecycle(capped);
  assert.equal(paused.status, "correction_cap");
  assert.equal((await f.captured()).length, 1);
  const quiet = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue without tools" } });
  assert.equal(quiet.status, "correction_cap");
  assert.match(quiet.summary, /findings of review cycle 1 remain unresolved/);
  assert.equal((await f.captured()).length, 1, "no reviewer invocation without a new qualifying call");
  const restored = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Restore SCRIPT" } });
  assert.equal(restored.status, "correction_cap", "an empty delta never drops restored unresolved findings");
  assert.match(restored.summary, /delta is empty, but the findings of review cycle 1 remain unresolved/);
  assert.equal((await f.captured()).length, 1, "the empty delta invokes no reviewer");
  await writeFile(join(f.artifactDir, "review-activity.json"), "{corrupt");
  const unknown = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue after corrupt boundary" } });
  for (const [run, label] of [[unknown, "unknown"], [await runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue again" } }), "repeat"]] as const) {
    assert.equal(run.status, "correction_cap", `${label}: never accepted`);
    assert.match(run.summary, /boundary cannot be verified; prior findings may remain unresolved/, label);
    assert.deepEqual(run.changedSinceLaunch, [{ status: "modified", path: "SCRIPT" }], `${label}: the actual delta is still reported`);
    assert.equal(JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8")).status, "correction_cap", label);
  }
  assert.equal((await f.captured()).length, 1, "an unverifiable boundary alone is not a qualifying call");
  const qualifying = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Edit SCRIPT with tools" } });
  assert.equal(qualifying.status, "reviewed", qualifying.error);
  assert.equal((await f.captured()).length, 2, "a new qualifying call still reviews and replaces the boundary");
  assert.equal(f.requests.length, 7);
});

test("qualifying activity persisted before an interrupted review still arms review despite the unverifiable boundary", async (t) => {
  const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes", "pass"] });
  f.setAction(async (request, n) => {
    if (n === 1) await f.edit(request, scriptContent);
    if (n === 2) await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved continuation\n");
  });
  const capped = { ...f.input, maxCorrectionCycles: 0 };
  assert.equal((await runInplaceLifecycle(capped)).status, "correction_cap");
  const activityPath = join(f.artifactDir, "review-activity.json");
  // As written by saveActivity(true) when a review over recorded qualifying work is interrupted.
  await writeFile(activityPath, JSON.stringify({ ...JSON.parse(await readFile(activityPath, "utf8")), inFlight: true, qualifyingSinceReview: true }));
  const resumed = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue without tools" } });
  assert.equal(resumed.status, "reviewed", resumed.error);
  assert.equal((await f.captured()).length, 2, "recorded qualifying work is reviewed, not dropped with the boundary");
  assert.equal(f.requests.length, 3);
});

test("an unverifiable boundary after needs_changes never completes an empty continuation as no_changes", async (t) => {
  for (const damage of ["corrupt", "missing", "inFlight"] as const) {
    const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes"] });
    f.setAction(async (request, n) => {
      if (n === 1) await f.edit(request, scriptContent);
      else await writeFile(join(f.workspaceRoot, "SCRIPT"), "old script\n"); // launch contents, unobserved
    });
    const capped = { ...f.input, maxCorrectionCycles: 0 };
    assert.equal((await runInplaceLifecycle(capped)).status, "correction_cap");
    const activityPath = join(f.artifactDir, "review-activity.json");
    if (damage === "corrupt") await writeFile(activityPath, "{corrupt");
    if (damage === "missing") await rm(activityPath);
    if (damage === "inFlight") await writeFile(activityPath, JSON.stringify({ ...JSON.parse(await readFile(activityPath, "utf8")), inFlight: true }));
    const continued = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Restore SCRIPT" } });
    assert.equal(continued.status, "correction_cap", damage);
    assert.deepEqual(continued.changedSinceLaunch, [], damage);
    assert.match(continued.summary, /boundary cannot be verified; prior findings may remain unresolved/, damage);
    assert.equal((await f.captured()).length, 1, `${damage}: no reviewer on the empty delta`);
    assert.equal(JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8")).status, "correction_cap", damage);
    const repeated = await runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue again without tools" } });
    assert.equal(repeated.status, "correction_cap", `${damage}: uncertainty survives another continuation`);
    assert.match(repeated.summary, /boundary cannot be verified; prior findings may remain unresolved/, damage);
    assert.equal((await f.captured()).length, 1, `${damage}: still no additional reviewer`);
    assert.equal(JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8")).status, "correction_cap", damage);
  }
});

test("missing retained evidence refuses a boundary-trusting continuation and a not-armed settlement", async (t) => {
  const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes"] });
  f.setAction(async (request, n) => {
    if (n === 1) await f.edit(request, scriptContent);
    else await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved continuation\n");
  });
  const capped = { ...f.input, maxCorrectionCycles: 0 };
  assert.equal((await runInplaceLifecycle(capped)).status, "correction_cap");
  await rm(join(f.artifactDir, "observed-tool-evidence.json"));
  await assert.rejects(runInplaceLifecycle({ ...capped, continuation: { instructions: "Continue" } }), /Persisted tool evidence .* is missing/);
  assert.equal((await f.captured()).length, 1);
  assert.equal(JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8")).status, "correction_cap", "no success replaces the paused result");

  const g = await fixture(t, { toolOnly: false });
  g.setAction(async (request, n) => {
    if (n === 1) await g.edit(request, scriptContent);
    else await writeFile(join(g.workspaceRoot, "REPORT"), "post-pass churn\n");
  });
  let removed = false;
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (!removed && stage === "after_rename" && path.startsWith(g.artifactDir) && path.endsWith("observed-tool-evidence.json") && g.requests.length === 2) {
      removed = true;
      await rm(path);
    }
  });
  try {
    await assert.rejects(runInplaceLifecycle(g.input), /Persisted tool evidence .* is missing/);
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
  assert.ok(removed, "the final-turn checkpoint was removed before settlement");
  assert.equal((await g.captured()).length, 1);
  assert.equal(existsSync(join(g.artifactDir, "result.json")), false, "no not-armed settlement is published without its evidence");
});

test("overflow classification never reads raw tool input; a call alone cannot rearm a passing review", async (t) => {
  const f = await fixture(t);
  let getterCalls = 0;
  f.setAction(async (request, n) => {
    if (n === 1) {
      await f.edit(request, scriptContent);
      for (let i = 0; i < MAX_OBSERVED_TOOL_EVENTS + 2; i++) await request.onToolObservation?.({ stage: "start", toolName: "read", toolInput: {} });
    }
    if (n === 2) {
      const toolInput = {} as Record<string, unknown>;
      Object.defineProperty(toolInput, "command", { enumerable: true, get() { getterCalls++; throw new Error("raw command getter invoked"); } });
      await request.onToolObservation?.({ stage: "start", toolName: "bash", toolInput });
    }
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(getterCalls, 0);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 1, "the overflowed call supplies no new captured reviewable activity");
  assert.equal((await f.captured()).length, 1);
  assert.equal(f.requests.length, 2);
  assert.match(result.summary, /best effort: missing, unsupported or incomplete observations/);
});

test("#754 a known write beyond a full event ledger still re-reviews once; truncation alone never does", async (t) => {
  const f = await fixture(t);
  f.setAction(async (request, n) => {
    if (n === 1) {
      await f.edit(request, scriptContent);
      for (let i = 0; i < MAX_OBSERVED_TOOL_EVENTS + 1; i++) await request.onToolObservation?.({ stage: "start", toolName: "read", toolInput: {} });
    }
    if (n === 2) await request.onToolObservation?.({ stage: "start", toolName: "write", toolInput: { path: "x".repeat(100000) } });
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles.length, 2, "the known write tool qualifies past the bounded ledger");
  assert.ok(result.reviewCycles[1]!.externalObservationRevision! > result.reviewCycles[0]!.externalObservationRevision!,
    "the positive-write revision advances even past overflow");
  assert.equal((await f.captured()).length, 2);
  assert.equal(f.requests.length, 3, "the idle final turn does not rearm on sticky truncation");
  assert.equal(result.toolObservationsTruncated, true, "the oversized write path could not be retained");
  assert.match(result.summary, /Later unattributed changes are NOT approved/);
});

test("valid empty structured event stream arms no automatic review and settles honestly unreviewed, never no_changes", async (t) => {
  const f = await fixture(t);
  f.setAction(async () => undefined);
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "unreviewed", result.error);
  assert.equal(result.reviewCycles.length, 0);
  assert.deepEqual(await f.captured(), [], "no reviewer process was invoked");
  assert.match(result.summary, /No automatic review ran\. No new qualifying structured tool activity was observed since launch/);
  assert.match(result.summary, /not proof that no effects occurred/);
  assert.ok(result.automaticReviewNotArmed);
  assert.match(buildInPlaceCompletionLines(result).join("\n"), /Review: not run \(no new qualifying tool activity\)/);
});

test("#754 structured snapshot FS-only idle activity arms no review; a read-only turn's own delta and a qualifying edit review", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  f.setAction(async () => {
    await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved SCRIPT rewrite\n");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "unreviewed", result.error);
  assert.deepEqual(await f.captured(), []);
  assert.deepEqual(result.changedSinceLaunch, [{ status: "modified", path: "SCRIPT" }], "the actual delta is still reported");
  const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
  assert.equal(durable.status, "unreviewed");
  assert.match(durable.automaticReviewNotArmed, /known read-only calls do not qualify/);
  assert.match(durable.automaticReviewNotArmed, /workspace changes from turns without tool activity/);
  // The same rewrite in a turn that also made a read is a real new delta in a
  // tool-active turn: it qualifies under the snapshot method. The identical
  // pass-response rewrite leaves no new delta, so it does not rearm.
  const h = await fixture(t, { toolOnly: false });
  h.setAction(async (request) => {
    await writeFile(join(h.workspaceRoot, "SCRIPT"), "unobserved SCRIPT rewrite\n");
    await request.onToolObservation?.({ stage: "end", toolName: "read", toolInput: { path: "SCRIPT" }, result: "old script" });
  });
  const active = await runInplaceLifecycle(h.input);
  assert.equal(active.status, "reviewed", active.error);
  assert.equal((await h.captured()).length, 1);
  assert.ok((await h.captured())[0]!.includes("unobserved SCRIPT rewrite"));
  assert.equal(h.requests.length, 2, "no post-pass review spam");
  assert.equal(active.passResponseActivity, "no_write_tool_calls");
  const g = await fixture(t, { toolOnly: false });
  g.setAction(async (request, n) => { if (n === 1) await g.edit(request, scriptContent); });
  const reviewed = await runInplaceLifecycle(g.input);
  assert.equal(reviewed.status, "reviewed", reviewed.error);
  assert.equal((await g.captured()).length, 1);
  // #759: the pass-response turn made no tool calls and changed nothing.
  assert.equal(reviewed.passResponseActivity, "no_tool_calls");
  assert.doesNotMatch(reviewed.automaticReviewNotArmed ?? "", /NOT approved/);
});

test("structured correction without qualifying activity keeps findings unresolved instead of re-reviewing or accepting", async (t) => {
  const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes", "pass"] });
  f.setAction(async (request, n) => {
    if (n === 1) await f.edit(request, scriptContent);
    else await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved correction\n");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "correction_cap");
  assert.deepEqual(result.reviewCycles.map((cycle) => cycle.verdict), ["needs_changes"]);
  assert.equal((await f.captured()).length, 1);
  assert.match(result.summary, /findings of review cycle 1 remain unresolved/);
  assert.equal(f.requests.length, 2, "the correction request still reached the executor");
});

test("#316 a correction keeps the ordinary gate for an identical rewrite; the same rewrite in the pass response stays quiet", async (t) => {
  for (const toolOnly of [true, false]) {
    const label = toolOnly ? "tool" : "snapshot";
    const f = await fixture(t, { toolOnly, verdicts: ["needs_changes", "pass"] });
    // Every turn rewrites SCRIPT with identical content: the correction turn is
    // not the same-pass window, so its known write still re-reviews.
    f.setAction(async (request) => { await f.edit(request, scriptContent); });
    const result = await runInplaceLifecycle(f.input);
    assert.equal(result.status, "reviewed", `${label}: ${result.error}`);
    assert.deepEqual(result.reviewCycles.map((cycle) => cycle.verdict), ["needs_changes", "pass"], label);
    assert.equal((await f.captured()).length, 2, `${label}: exact reviewer invocations`);
    assert.equal(f.requests.length, 3, `${label}: initial, correction, one pass response`);
  }
});

test("run-as-binary keeps needs_changes corrections, then reports its final pass response as evidence without another review", async (t) => {
  const f = await fixture(t, { toolOnly: false, opaque: true, verdicts: ["needs_changes", "pass"] });
  f.setAction(async (_request, n) => {
    if (n === 1) await writeFile(join(f.workspaceRoot, "SCRIPT"), "first unobserved attempt\n");
    if (n === 2) await writeFile(join(f.workspaceRoot, "SCRIPT"), "corrected unobserved attempt\n");
    if (n === 3) await writeFile(join(f.workspaceRoot, "FINAL-NOTE"), "final pass-response output\n");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.deepEqual(result.reviewCycles.map((cycle) => cycle.verdict), ["needs_changes", "pass"]);
  assert.equal((await f.captured()).length, 2, "no review after the final pass response");
  assert.equal(f.requests.length, 3);
  assert.ok(result.changedSinceLaunch.some((change) => change.path === "FINAL-NOTE"), "final delta is reported");
  assert.match(result.summary, /^Worker claim turn 3/, "final turn text reaches the parent");
  assert.match(result.summary, /captured but NOT reviewed: added FINAL-NOTE/);
  assert.match(result.summary, /No new originating-task captured reviewable activity was observed in the final pass-response turn/);
  assert.match(result.summary, /not certified by that pass/);
  const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
  assert.match(durable.automaticReviewNotArmed, /added FINAL-NOTE/);
  const evidence = JSON.parse(await readFile(join(f.artifactDir, "observed-tool-evidence.json"), "utf8"));
  assert.ok(evidence.finalAssistantSummaries.includes("Worker claim turn 3"));
  assert.deepEqual((await readObservedToolEvidence(f.artifactDir)).events, [], "no tool calls are fabricated");
  assert.match(buildInPlaceCompletionLines(result).join("\n"), /passed for the earlier reviewed delta only/);
});

test("run-as-binary pass finalization still applies newer deferred steering and reviews it", async (t) => {
  const f = await fixture(t, { toolOnly: false, opaque: true });
  let deferred = [{ instruction: "STEER-AFTER-PASS rename output", instructionId: "steer-1" }];
  f.input.takeDeferredSteering = async () => {
    // Deliver only after the final pass response has run.
    if (f.requests.length < 2) return [];
    const items = deferred; deferred = []; return items;
  };
  f.setAction(async (_request, n) => {
    if (n === 1) await writeFile(join(f.workspaceRoot, "SCRIPT"), "first\n");
    if (n === 2) await writeFile(join(f.workspaceRoot, "FINAL"), "pass response\n");
    if (n === 3) await writeFile(join(f.workspaceRoot, "STEERED"), "steered\n");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.ok(f.requests[2]!.includes("STEER-AFTER-PASS"), "steering reached the executor");
  assert.equal((await f.captured()).length, 2, "the steered work received its own review");
  assert.ok(result.reviewCycles[1]!.changedSinceLaunch.some((change) => change.path === "STEERED"));
});

test("snapshot default shares one frozen attribution/reviewer pair and keeps ordinary workspace-diff scope", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => { captures++; return original(...args); });
  f.setAction(async (request, n) => {
    if (n === 1) { await f.edit(request, scriptContent); await writeFile(join(f.workspaceRoot, "REPORT"), "independent report writer\n"); }
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error); assert.equal(result.evidenceMethod, "snapshot");
  assert.equal(captures, 3, "launch, attribution, and confirmation only: reviewer never recaptures whole root");
  assert.ok(result.changedSinceLaunch.some((c) => c.path === "REPORT"), "snapshot default still includes concurrent writers");
  const before = result.baseline.snapshot!;
  await assert.rejects(runReview({ cwd: f.workspaceRoot, request: "invalid pair", before, config: f.input.config,
    evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "inplace" },
    preparedSnapshots: { before, after: { ...before, cwd: f.root } },
  }), /invalid prepared snapshot/);
});

test("#803 fallback-Off initial acquisition failure lets work proceed and settles explicitly unreviewed without a reviewer", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { captures++; throw new Error("injected acquisition fault"); });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "unreviewed", result.error);
  assert.equal(f.requests.length, 1, "the executor still ran in place");
  assert.equal(await readFile(join(f.workspaceRoot, "SCRIPT"), "utf8"), scriptContent, "writes remain in place");
  assert.deepEqual(await f.captured(), [], "no reviewer ran");
  assert.equal(result.reviewCycles.length, 0);
  assert.equal(captures, 1, "no capture is retried over the review-disabled launch basis");
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0]!, /^WARNING: InPlace review disabled \(task tool-evidence-303\): launch baseline capture failed \(injected acquisition fault\) and the snapshot-failure fallback is Off/);
  assert.doesNotMatch(f.warnings[0]!, /\n\s+at |Tools only \(snapshot-failure fallback\)/);
  assert.equal(result.evidenceMethod, undefined, "no evidence method covered this work");
  assert.deepEqual(result.reviewEvidenceUnavailable, { operation: "launch baseline capture", reason: "injected acquisition fault" });
  assert.match(result.attributionError!, /not snapshot-captured: launch baseline capture failed/);
  assert.doesNotMatch(result.attributionError!, /Tools only/);
  assert.equal(result.baseline.mode, "tool");
  const basis = JSON.parse(await readFile(join(f.artifactDir, "baseline.json"), "utf8"));
  assert.equal(basis.reviewDisabled, true); assert.equal(basis.fallback, undefined); assert.equal(basis.files, undefined);
  const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
  assert.equal(durable.status, "unreviewed"); assert.equal(durable.evidenceMethod, undefined);
  assert.equal(durable.reviewEvidenceUnavailable.operation, "launch baseline capture");
  const lines = buildInPlaceCompletionLines(result).join("\n");
  assert.match(lines, /WARNING: InPlace review disabled/);
  assert.doesNotMatch(lines, /Review: passed|snapshot-failure fallback\)/);
  // A continuation never captures over earlier unreviewed work and stays unreviewed.
  const continued = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue in place" } });
  assert.equal(continued.status, "unreviewed", continued.error);
  assert.equal(captures, 1);
  assert.deepEqual(await f.captured(), []);
  assert.match(continued.summary, /no launch snapshot was captured for this task at its first dispatch/);
  assert.equal(f.warnings.length, 2);
});

test("#803 continuation over a review-disabled basis still refuses corrupt, mismatched or policy-mismatched persisted state", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("injected acquisition fault"); });
  assert.equal((await runInplaceLifecycle(f.input)).status, "unreviewed");
  const next = { ...f.input, continuation: { instructions: "Continue" } };
  const basisPath = join(f.artifactDir, "baseline.json"), evidencePath = join(f.artifactDir, "observed-tool-evidence.json");
  const basis = await readFile(basisPath, "utf8"), evidence = await readFile(evidencePath, "utf8");
  await writeFile(basisPath, "{corrupt"); await assert.rejects(runInplaceLifecycle(next), /could not be read/); await writeFile(basisPath, basis);
  await writeFile(basisPath, basis.replace('"reviewDisabled": true', '"fallback": true')); await assert.rejects(runInplaceLifecycle(next), /malformed, foreign, or tampered/); await writeFile(basisPath, basis);
  await rm(evidencePath); await assert.rejects(runInplaceLifecycle(next), /missing/); await writeFile(evidencePath, evidence);
  await assert.rejects(runInplaceLifecycle({ ...next, task: { ...next.task, reviewEvidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "inplace" } } }),
    /does not match the task's captured review-evidence policy/);
  await mkdir(join(f.artifactDir, "snapshot-recovery"));
  await writeFile(join(f.artifactDir, "snapshot-recovery", "baseline.json"), "{}");
  await assert.rejects(runInplaceLifecycle(next), /unexpected recovery snapshot basis/);
  await rm(join(f.artifactDir, "snapshot-recovery"), { recursive: true });
  assert.deepEqual(await f.captured(), [], "no refusal ever became a review");
  assert.equal((await runInplaceLifecycle(next)).status, "unreviewed");
});

test("#803 configuration and cancellation failures stay blocking under both fallback settings", async (t) => {
  for (const fallback of [false, true]) {
    const invalid = await fixture(t, { toolOnly: false, fallback });
    invalid.input.config.maxFileBytes = -1;
    await assert.rejects(runInplaceLifecycle(invalid.input), /Invalid review snapshot limits/);
    assert.equal(invalid.requests.length, 0); assert.equal(invalid.warnings.length, 0);
    // An abort-classified capture error becomes the owned signal's reason; a
    // genuine error that raced the abort stays visible. Both stay blocking.
    for (const racedAnotherError of [false, true]) {
      const cancelled = await fixture(t, { toolOnly: false, fallback });
      const abort = new AbortController();
      const mocked = t.mock.method(capture, "createWorkspaceSnapshot", async () => {
        abort.abort(new Error("cancelled during capture"));
        const interrupted = new Error("capture interrupted");
        if (!racedAnotherError) interrupted.name = "AbortError";
        throw interrupted;
      });
      await assert.rejects(runInplaceLifecycle({ ...cancelled.input, signal: abort.signal }),
        racedAnotherError ? /capture interrupted/ : /cancelled during capture/);
      assert.equal(cancelled.requests.length, 0); assert.equal(cancelled.warnings.length, 0);
      assert.equal(existsSync(join(cancelled.artifactDir, "baseline.json")), false, "no basis is published for a cancelled capture");
      mocked.mock.restore();
    }
  }
});

test("production tool-only completion notification stays truthful without the unreviewed-work warning after unobserved sibling writes", async (t) => {
  const f = await fixture(t);
  f.input.config.review!.evidence!.inplaceToolOnly = true;
  f.setAction(async (request, turn) => {
    if (turn === 1) await f.edit(request, scriptContent);
    if (turn === 2) await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved sibling after pass\n");
  });
  t.mock.method(executorAdapters, "createExecutorAdapter", (...args: Parameters<typeof executorAdapters.createExecutorAdapter>) => {
    assert.ok(args[1]);
    return f.input.adapterFactory!(args[0], args[1]);
  });
  const notices: string[] = [];
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  const controller = new BackgroundExecutionController({
    pi: { sendMessage: (message: { content: unknown }) => {
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      notices.push(text);
      if (text.includes("finished in place")) complete();
    } }, config: f.input.config, state: createState(), cwd: () => f.workspaceRoot, notify() {},
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const started = await controller.start([{ title: "SCRIPT", instructions: "Update SCRIPT", acceptanceCriteria: ["SCRIPT updated"] }], "inplace");
    await Promise.race([completed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("completion deadline")), 20000); })]);
    const task = controller.inspect(started.executionId).tasks[0]!;
    assert.equal(task.state, "reported");
    assert.equal((await f.captured()).length, 1);
    const notification = notices.find((notice) => notice.includes("finished in place"))!;
    // #759 middle ground: the pass-response turn made no tool calls, but Tools
    // only cannot see the unobserved sibling write, so the pass is reported
    // with an explicit no-certification caveat rather than as unreviewed work.
    assert.match(notification, /Review: passed; final response turn made no tool calls \(Tools only: workspace changes are not captured, so this does not certify the workspace\)\./);
    assert.match(notification, /Workspace changes since launch: not snapshot-captured; tool evidence does not certify no changes\./);
    assert.match(notification, /InPlace review evidence: Tools only; no exact workspace snapshot certification\./);
    assert.doesNotMatch(notification, /Review: passed\./, "never an uncaveated plain pass under Tools only");
    assert.doesNotMatch(notification, /earlier reviewed delta only|NOT approved/);
    assert.match(task.summary!, /does not certify the workspace/);
    assert.doesNotMatch(task.summary!, /NOT approved/);
  } finally {
    if (timer) clearTimeout(timer);
    await controller.shutdown(); await controller.detach();
  }
});

test("production controller fallback warns through originating UI/outcome for success and errors with quiet notifications and YouShouldKnow Off", async (t) => {
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("actual initial/later capture failure"); });
  const priorEnvironment = sandboxEnvironment.map((key) => process.env[key]);
  let owned: Sandbox | undefined;
  const executionRoots: string[] = [];
  for (const verdict of ["pass", "error"]) {
    const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: [verdict] });
    owned = f.sandbox;
    f.input.config.review!.evidence!.inplaceToolOnly = false;
    f.input.config.review!.evidence!.snapshotFailureFallback = true;
    f.input.config.youShouldKnow = { enabled: false, completionGuidance: false };
    f.input.config.execution!.subtaskNotifications = "quiet";
    f.input.config.externalAgents!.executor!.execution!.args = ["-e", "process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));console.log(JSON.stringify({type:'assistant',text:'binary claim only'}));});"];
    const ui: string[] = [], model: string[] = [];
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const controller = new BackgroundExecutionController({
      pi: { sendMessage: (message: { content: unknown }) => {
        const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        model.push(text);
        if (text.includes(verdict === "pass" ? "finished in place" : "stopped before settlement")) complete();
      } },
      config: f.input.config, state: createState(), cwd: () => f.workspaceRoot,
      notify: (message) => { ui.push(message); },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const started = await controller.start([{ title: "fallback origin", instructions: "Return a summary", acceptanceCriteria: ["summary returned"] }], "inplace");
      const rel = relative(f.sandbox.root, started.root);
      assert.ok(!isAbsolute(rel) && !rel.startsWith(".."), "execution recovery root belongs to this invocation's scratch allocation");
      executionRoots.push(started.root);
      await Promise.race([completed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("controller completion deadline")), 30000); })]);
      const result = controller.inspect(started.executionId).tasks[0]!;
      assert.equal(result.state, verdict === "pass" ? "reported" : "paused_recoverable");
      assert.equal(ui.filter((s) => s.startsWith("WARNING: InPlace")).length, 2, "first baseline and later cycle each emit always-on UI warnings");
      assert.match(model.join("\n"), /WARNING: InPlace snapshot-failure fallback/);
      assert.match(result.summary!, /WARNING: InPlace/);
    } finally {
      if (timer) clearTimeout(timer);
      await controller.shutdown(); await controller.detach();
    }
  }
  assert.ok(owned);
  await owned.dispose();
  assert.equal(existsSync(owned.root), false);
  assert.ok(executionRoots.every((root) => !existsSync(root)), "paused recovery roots are removed only after controller children settle");
  assert.deepEqual(sandboxEnvironment.map((key) => process.env[key]), priorEnvironment);
});

test("enabled initial/later repeated fallback warns on each actual use, preserves SCRIPT, retries each correction, and remains origin-correct in durable outcomes", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["needs_changes", "pass"] });
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { captures++; throw new Error("injected acquisition fault"); });
  f.setAction(async (request, n) => { if (n < 3) await f.edit(request, scriptContent + `# revision ${n}\n`); });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(captures, 3); assert.equal(f.warnings.length, 3);
  assert.equal(result.reviewCycles.length, 2); assert.equal(result.evidenceMethod, "tool-only-fallback");
  await assertContent(result);
  for (const prompt of await f.captured()) assert.match(prompt, /WARNING: InPlace snapshot-failure fallback/);
  assert.ok(f.requests.slice(1).every((p) => p.includes("WARNING: InPlace")), "implementing model sees fallback, not just telemetry");
  const durable = await readFile(join(f.artifactDir, "result.json"), "utf8");
  assert.match(durable, /Tools only \(snapshot-failure fallback\)/); assert.match(durable, /WARNING: InPlace/);
  assert.match(buildInPlaceCompletionLines(result).join("\n"), /WARNING: InPlace/);
});

test("later capture fault: fallback Off settles unreviewed without a reviewer and retries on continuation; enabled fallback preserves existing snapshot basis", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0, failing = true;
    const mocked = t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      if (++captures > 1 && failing) throw new Error("later acquisition fault");
      return original(...args);
    });
    const savedBasis = async () => readFile(join(f.artifactDir, "baseline.json"), "utf8");
    if (!fallback) {
      const result = await runInplaceLifecycle(f.input);
      const basis = await savedBasis();
      assert.equal(result.status, "unreviewed", result.error);
      assert.deepEqual(await f.captured(), [], "no reviewer approval without evidence");
      assert.equal(result.baseline.mode, "non_git", "the original launch snapshot basis is preserved");
      assert.equal(f.warnings.length, 1);
      assert.match(f.warnings[0]!, /workspace snapshot capture for comparison with the launch basis after executor turn 1 failed \(later acquisition fault\)/);
      assert.equal(result.reviewEvidenceUnavailable?.reason, "later acquisition fault");
      assert.deepEqual(result.changedSinceLaunch, []); assert.match(result.attributionError!, /not snapshot-captured/);
      assert.match(JSON.stringify(await readObservedToolEvidence(f.artifactDir)), /actual retained SCRIPT body 303/, "retained observations survive");
      // Fallback is not sticky: a continuation retries capture against the same basis.
      failing = false;
      const resumed = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } });
      assert.equal(resumed.status, "reviewed", resumed.error);
      assert.equal(resumed.evidenceMethod, "snapshot"); assert.equal(resumed.reviewEvidenceUnavailable, undefined);
      assert.equal((await f.captured()).length, 1);
      assert.equal(await savedBasis(), basis, "the durable launch basis was never re-captured");
    } else {
      const result = await runInplaceLifecycle(f.input);
      assert.equal(result.status, "reviewed", result.error); assert.equal(result.baseline.mode, "non_git");
      assert.equal(f.warnings.length, 1); await assertContent(result);
      assert.match(f.warnings[0]!, /^WARNING: InPlace snapshot-failure fallback \(task tool-evidence-303\): workspace snapshot capture for comparison with the launch basis after executor turn 1 failed \(later acquisition fault\)\. WARNING: Review evidence method: Tools only \(snapshot-failure fallback\)/);
      assert.match(f.warnings[0]!, /original launch snapshot is preserved/);
    }
    mocked.mock.restore();
  }
});

test("#803 actual initial fallback reaches the reviewer even without observations; a prior completed review is never repeated by failure alone", async (t) => {
  for (const launchFails of [true, false]) {
    const f = await fixture(t, { toolOnly: false, fallback: true });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      if (++captures > 1 || launchFails) throw new Error("no snapshot available");
      return original(...args);
    });
    f.setAction(async () => {});
    const result = await runInplaceLifecycle(f.input);
    assert.equal(result.status, "reviewed", result.error);
    assert.equal((await f.captured()).length, 1, "the initial fallback assessment reached the reviewer");
    assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
    assert.ok(f.warnings.some((w) => w.includes(launchFails ? "launch baseline capture failed (no snapshot available)" : "after executor turn 1 failed (no snapshot available)")));
    assert.match((await f.captured())[0]!, /WARNING: InPlace snapshot-failure fallback/);
    t.mock.restoreAll();
  }
  for (const verdict of ["pass", "needs_changes"]) {
    const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: [verdict] });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      if (++captures > 2) throw new Error("post-review capture fault");
      return original(...args);
    });
    f.setAction(async (request, n) => { if (n === 1) await f.edit(request, scriptContent); });
    const result = await runInplaceLifecycle(f.input);
    assert.equal((await f.captured()).length, 1, "the failure alone never starts a repeat review");
    assert.equal(result.status, verdict === "pass" ? "reviewed" : "correction_cap", result.error);
    assert.equal(f.warnings.length, 1);
    if (verdict === "needs_changes") assert.match(result.summary, /No progress: the findings of review cycle 1 remain unresolved/);
    t.mock.restoreAll();
  }
});

test("#803 fallback Off after a valid review keeps the pass only for its reviewed interval and keeps findings unresolved", async (t) => {
  for (const verdict of ["pass", "needs_changes"]) {
    const f = await fixture(t, { toolOnly: false, verdicts: [verdict] });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      if (++captures > 2) throw new Error("post-review capture fault");
      return original(...args);
    });
    const result = await runInplaceLifecycle(f.input);
    assert.equal((await f.captured()).length, 1, "no reviewer ran after the failure");
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0]!, /WARNING: InPlace review disabled .*after executor turn 2 failed \(post-review capture fault\)/);
    assert.equal(result.reviewEvidenceUnavailable?.reason, "post-review capture fault");
    if (verdict === "pass") {
      assert.equal(result.status, "unreviewed", "no verdict covers the interval after the failure");
      assert.equal(result.reviewCycles[0]!.verdict, "pass", "the earlier pass stays in its own cycle");
      assert.equal(inPlaceReviewDisposition(result), "disabled");
      assert.match(result.summary, /Review cycle 1 passed only the delta it reviewed; later work is unreviewed and not certified by that pass/);
      assert.match(result.evidenceCoverageNotice!, /Review cycle 1 passed only the delta it reviewed/);
    } else {
      assert.equal(result.status, "correction_cap");
      assert.match(result.error!, /review findings unresolved/);
      assert.match(result.summary, /findings of review cycle 1 remain unresolved/);
    }
    t.mock.restoreAll();
  }
});

test("#803 an operational comparison failure after both snapshots are acquired settles under both settings; programmer errors stay blocking", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    let compares = 0;
    const originalCompare = capture.compareSnapshots;
    t.mock.method(capture, "compareSnapshots", (...args: Parameters<typeof originalCompare>) => {
      if (++compares === 1) throw new RangeError("comparison exhausted");
      return originalCompare(...args);
    });
    const result = await runInplaceLifecycle(f.input);
    assert.equal(compares >= 1, true);
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0]!, /workspace snapshot comparison with the launch basis after executor turn 1 failed \(comparison exhausted\)/);
    assert.doesNotMatch(f.warnings[0]!, /snapshot capture failed|capture for comparison/i, "a comparison failure never reports a capture failure");
    assert.match(f.warnings[0]!, fallback ? /^WARNING: InPlace snapshot-failure fallback/ : /^WARNING: InPlace review disabled/);
    assert.equal(result.baseline.mode, "non_git", "the verified launch basis is preserved");
    if (fallback) {
      assert.equal(result.status, "reviewed", result.error);
      assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
      assert.equal((await f.captured()).length, 1);
      await assertContent(result);
    } else {
      assert.equal(result.status, "unreviewed", result.error);
      assert.deepEqual(await f.captured(), []);
      assert.equal(result.reviewEvidenceUnavailable?.reason, "comparison exhausted");
    }
    t.mock.restoreAll();
    for (const fault of [new TypeError("compare bug"), new assert.AssertionError({ message: "compare invariant" }), new Error("ordinary compare bug")]) {
      const programmer = await fixture(t, { toolOnly: false, fallback });
      t.mock.method(capture, "compareSnapshots", () => { throw fault; });
      await assert.rejects(runInplaceLifecycle(programmer.input), (error) => error === fault);
      assert.deepEqual(await programmer.captured(), []); assert.equal(programmer.warnings.length, 0);
      t.mock.restoreAll();
    }
    // A programmer fault thrown INSIDE acquisition is wrapped by the shared API but stays blocking.
    for (const failingCapture of [1, 2]) {
      const wrapped = await fixture(t, { toolOnly: false, fallback });
      const original = capture.createWorkspaceSnapshot;
      let captures = 0;
      t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
        if (++captures === failingCapture) throw new TypeError("capture implementation bug");
        return original(...args);
      });
      await assert.rejects(runInplaceLifecycle(wrapped.input), (error: unknown) =>
        error instanceof ReviewEvidenceCaptureFailure && error.cause instanceof TypeError);
      assert.equal(wrapped.requests.length, failingCapture === 1 ? 0 : 1);
      assert.deepEqual(await wrapped.captured(), []); assert.equal(wrapped.warnings.length, 0);
      t.mock.restoreAll();
    }
  }
});

test("#803 the actual reviewer input names the failed operation, truthfully for capture versus comparison, under both settings", async (t) => {
  for (const fallback of [false, true]) {
    for (const kind of ["capture", "comparison"] as const) {
      const f = await fixture(t, { toolOnly: false, fallback });
      const original = capture.createWorkspaceSnapshot;
      const originalCompare = capture.compareSnapshots;
      let captures = 0, compares = 0;
      if (kind === "capture") {
        t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
          if (++captures > 1) throw new Error("injected capture fault");
          return original(...args);
        });
      } else {
        t.mock.method(capture, "compareSnapshots", (...args: Parameters<typeof originalCompare>) => {
          if (++compares === 1) throw new RangeError("injected comparison fault");
          return originalCompare(...args);
        });
      }
      const operation = kind === "capture"
        ? "workspace snapshot capture for comparison with the launch basis after executor turn 1 failed (injected capture fault)"
        : "workspace snapshot comparison with the launch basis after executor turn 1 failed (injected comparison fault)";
      // A comparison never reports a capture failure, and a capture failure is
      // never relabelled as a comparison of two acquired snapshots.
      const miswording = kind === "capture" ? /snapshot comparison with/ : /capture for comparison|snapshot capture failed/i;
      const result = await runInplaceLifecycle(f.input);
      assert.equal(f.warnings.length, 1);
      assert.ok(f.warnings[0]!.includes(operation), `${kind}: ${f.warnings[0]}`);
      assert.doesNotMatch(f.warnings[0]!, miswording, `${kind}: warning names only the operation that failed`);
      if (!fallback) {
        assert.equal(result.status, "unreviewed", result.error);
        assert.deepEqual(await f.captured(), [], "fallback Off runs no reviewer at all");
        assert.equal(result.reviewEvidenceUnavailable?.reason, `injected ${kind} fault`);
      } else {
        assert.equal(result.status, "reviewed", result.error);
        const prompts = await f.captured();
        assert.equal(prompts.length, 1);
        // The real reviewer transmission (the fixture reviewer's own stdin),
        // not only the delivered UI warning.
        assert.ok(prompts[0]!.includes(`WARNING: InPlace snapshot-failure fallback (task tool-evidence-303): ${operation}`),
          `${kind}: reviewer input: ${prompts[0]!.slice(0, 600)}`);
        assert.doesNotMatch(prompts[0]!, miswording, `${kind}: reviewer input names only the operation that failed`);
        // A failed capture or comparison never claims snapshotting was omitted
        // or that Tools only was the selected method for this interval.
        assert.doesNotMatch(prompts[0]!, /snapshotting was omitted|not captured under the selected Tools only method/,
          `${kind}: reviewer input never claims snapshotting was skipped`);
        assert.match(prompts[0]!, /No verified snapshot delta is supplied for this assessment/, `${kind}: truthful snapshot disclosure`);
        assert.match(prompts[0]!, /No verified workspace delta is supplied for this assessment/, `${kind}: truthful delta disclosure`);
      }
      t.mock.restoreAll();
    }
  }
});

test("#803 the attributed delta reaches the reviewer and the exact prepared pair is never re-compared under both settings", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    const originalCompare = capture.compareSnapshots;
    const compared: Array<{ before: Parameters<typeof originalCompare>[0]; after: Parameters<typeof originalCompare>[1] }> = [];
    t.mock.method(capture, "compareSnapshots", (...args: Parameters<typeof originalCompare>) => {
      compared.push({ before: args[0], after: args[1] });
      return originalCompare(...args);
    });
    const result = await runInplaceLifecycle(f.input);
    assert.equal(result.status, "reviewed", result.error);
    assert.equal(result.evidenceMethod, "snapshot", "both settings review the actual snapshot delta");
    assert.ok(compared.length >= 1, "the worker compared the workspace for attribution");
    for (let index = 1; index < compared.length; index++) {
      for (let earlier = 0; earlier < index; earlier++) {
        assert.ok(compared[index]!.before !== compared[earlier]!.before || compared[index]!.after !== compared[earlier]!.after,
          "the shared reviewer never re-compares an already validated before→after pair");
      }
    }
    // The reviewer assessed the attributed delta, not a re-derived or empty one.
    const prompt = (await f.captured())[0]!;
    assert.match(prompt, /Recorded workspace delta since launch \([1-9]\d* path\(s\) changed\)/);
    assert.match(prompt, /modified: SCRIPT/);
    t.mock.restoreAll();
  }
});

test("#803 a launch capture failure assessed by a successful later recovery stays a fallback, never ordinary Tools only", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    // Only the launch baseline capture fails; the first recovery capture succeeds.
    if (++captures === 1) throw new Error("launch capture unavailable");
    return original(...args);
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback",
    "the durable cycle agrees with the fallback warning for the uncovered interval");
  const prompt = (await f.captured())[0]!;
  assert.match(prompt, /Review evidence method: Tools only \(snapshot-failure fallback\)/, "the reviewer header names the fallback");
  assert.doesNotMatch(prompt, /Review evidence method: Tools only\. /, "never relabelled as ordinary Tools only");
  assert.match(prompt, /launch baseline capture failed \(launch capture unavailable\)/);
  const recovery = JSON.parse(await readFile(join(f.artifactDir, "snapshot-recovery", "baseline.json"), "utf8"));
  assert.equal(recovery.toolOnlyHistory, true, "the recovered snapshot stays only for subsequent comparisons");
  t.mock.restoreAll();
});

test("#803 first recovery on continuation preserves the retained launch fallback provenance", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["error", "pass"] });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures <= 2) throw new Error("capture unavailable before continuation");
    return original(...args);
  });
  f.setAction(async (request, n) => {
    if (n <= 2) await f.edit(request, `${scriptContent}# turn ${n}\n`);
  });
  const stopped = await runInplaceLifecycle(f.input);
  assert.equal(stopped.status, "review_error");
  const resumed = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue with retained work" } });
  assert.equal(resumed.status, "reviewed", resumed.error);
  const prompt = (await f.captured()).at(-1)!;
  assert.match(prompt, /Review evidence method: Tools only \(snapshot-failure fallback\)/);
  assert.doesNotMatch(prompt, /snapshotting was omitted|not captured under the selected Tools only method/);
  const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
  assert.equal(durable.reviewCycles[0].evidenceMethod, "tool-only-fallback");
  t.mock.restoreAll();
});

test("#803 cancellation during an awaited post-turn evidence warning settles cancelled with automatic review disabled under both settings", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    f.input.config.review!.subtaskEnabled = false; // Automatic subtask review is Off.
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      if (++captures > 1) throw new Error("post-turn capture fault");
      return original(...args);
    });
    const abort = new AbortController();
    const result = await runInplaceLifecycle({ ...f.input, signal: abort.signal, onEvidenceWarning: async (message) => {
      f.warnings.push(message);
      abort.abort(new Error("cancelled while the post-turn warning was delivered"));
    } });
    assert.equal(result.status, "cancelled", result.error);
    assert.equal(f.warnings.length, 1);
    assert.deepEqual(await f.captured(), [], "no reviewer ran");
    assert.equal(await readFile(join(f.workspaceRoot, "SCRIPT"), "utf8"), scriptContent, "writes already performed stay in place");
    assert.ok(existsSync(join(f.workspaceRoot, "REPORT-1")), "the worker's other write is preserved");
    t.mock.restoreAll();
  }
});

test("#803 a multiline quoted credential in an evidence fault never survives into the warning, durable evidence, or reviewer input", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures > 1) {
      throw new Error('failed to read the evidence config token="first-fragment-value\nsecond-fragment-line"\n    at loadFrame (config.js:9:9)');
    }
    return original(...args);
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0]!, /token="\[REDACTED\]"/, f.warnings[0]!);
  const evidence = JSON.stringify(await readObservedToolEvidence(f.artifactDir));
  const surfaces: Array<[string, string]> = [
    ["warning", f.warnings[0]!],
    ["durable evidence", evidence],
    ["reviewer input", (await f.captured()).join("\n")],
  ];
  for (const [surface, body] of surfaces) {
    assert.doesNotMatch(body, /first-fragment-value|second-fragment-line|loadFrame/, `${surface} leaks the credential or a stack frame`);
  }
  t.mock.restoreAll();
});

test("#803 production controller reports a fallback-Off failure after a pass as unreviewed, never accepted", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  f.input.config.review!.evidence!.inplaceToolOnly = false;
  f.input.config.review!.evidence!.snapshotFailureFallback = false;
  f.setAction(async (request, turn) => { if (turn === 1) await f.edit(request, scriptContent); });
  const original = capture.createWorkspaceSnapshot;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (existsSync(f.prompts)) throw new Error("post-pass capture fault");
    return original(...args);
  });
  t.mock.method(executorAdapters, "createExecutorAdapter", (...args: Parameters<typeof executorAdapters.createExecutorAdapter>) => {
    assert.ok(args[1]);
    return f.input.adapterFactory!(args[0], args[1]);
  });
  const notices: string[] = [];
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  const controller = new BackgroundExecutionController({
    pi: { sendMessage: (message: { content: unknown }) => {
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      notices.push(text);
      if (text.includes("finished in place")) complete();
    } }, config: f.input.config, state: createState(), cwd: () => f.workspaceRoot, notify() {},
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const started = await controller.start([{ title: "SCRIPT", instructions: "Update SCRIPT", acceptanceCriteria: ["SCRIPT updated"] }], "inplace");
    await Promise.race([completed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("completion deadline")), 20000); })]);
    const task = controller.inspect(started.executionId).tasks[0]!;
    assert.equal((await f.captured()).length, 1, "one real review; the failure never repeats it");
    const structured = task.result!.taskResults[0]!;
    assert.equal(structured.status, "completed_unreviewed");
    assert.equal(structured.unreviewed, true);
    assert.notEqual(structured.status, "accepted");
    const notification = notices.find((notice) => notice.includes("finished in place"))!;
    assert.match(notification, /Review: disabled\./);
    assert.doesNotMatch(notification, /Review: passed/);
    assert.match(notification, /Review cycle 1 passed only the delta it reviewed\. No snapshot coverage for later work/);
    assert.match(notification, /WARNING: InPlace review disabled .*post-pass capture fault/);
  } finally {
    if (timer) clearTimeout(timer);
    await controller.shutdown(); await controller.detach();
  }
});

test("#803 a recorded prior reviewer invocation (error verdict, published or unpublished) is never repeated by a no-observation fallback continuation", async (t) => {
  for (const unpublished of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["error", "pass"] });
    t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("no snapshot available"); });
    f.setAction(async () => {});
    if (unpublished) {
      setDurableWriteFaultInjectionForTesting((stage, path) => {
        if (stage === "before_rename" && /cycle-\d+\.json$/.test(path)) throw new Error("cycle publication fault");
      });
    }
    let stopped: InPlaceLifecycleResult;
    try { stopped = await runInplaceLifecycle(f.input); }
    finally { setDurableWriteFaultInjectionForTesting(undefined); }
    assert.equal(stopped.status, "review_error");
    assert.equal((await f.captured()).length, 1, "the first fallback assessment reached the reviewer");
    const names = await readdir(join(f.artifactDir, "reviews", "inplace"));
    assert.ok(names.some((name) => (unpublished ? /^cycle-000001\.json\.unpublished$/ : /^cycle-000001\.json$/).test(name)), names.join(","));
    const continued = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Confirm" } });
    assert.equal((await f.captured()).length, 1, "no second reviewer without qualifying activity");
    assert.equal(continued.status, "unreviewed", continued.error);
    t.mock.restoreAll();
  }
});

test("#803 fallback-Off settlement refuses when the observed-tool checkpoint disappears after the warning", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0, removed = false;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures > 1) throw new Error("later capture unavailable");
    return original(...args);
  });
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (!removed && stage === "after_rename" && path.endsWith("observed-tool-evidence.json")
      && (await readFile(path, "utf8")).includes("WARNING: InPlace review disabled")) {
      removed = true;
      await rm(path);
    }
  });
  try {
    await assert.rejects(runInplaceLifecycle(f.input), /Persisted tool evidence .* is missing/);
    assert.equal(removed, true);
    assert.deepEqual(await f.captured(), []);
    assert.equal(existsSync(join(f.artifactDir, "result.json")), false, "no successful result is published without required evidence");
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
});

test("#803 an intact tool-mode basis whose origin mismatches the captured policy is refused before executor or reviewer", async (t) => {
  const fallbackTask = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["error"] });
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("no snapshot available"); });
  assert.equal((await runInplaceLifecycle(fallbackTask.input)).status, "review_error");
  assert.equal(JSON.parse(await readFile(join(fallbackTask.artifactDir, "baseline.json"), "utf8")).fallback, true);
  const requests = fallbackTask.requests.length, prompts = (await fallbackTask.captured()).length;
  await assert.rejects(runInplaceLifecycle({ ...fallbackTask.input, continuation: { instructions: "Continue" },
    task: { ...fallbackTask.input.task, reviewEvidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "inplace" } } }),
  /persisted snapshot-failure fallback launch basis does not match the task's captured review-evidence policy/);
  assert.equal(fallbackTask.requests.length, requests, "no executor turn ran");
  assert.equal((await fallbackTask.captured()).length, prompts, "no reviewer ran");
  t.mock.restoreAll();
  const toolTask = await fixture(t, { verdicts: ["error"] });
  assert.equal((await runInplaceLifecycle(toolTask.input)).status, "review_error");
  const toolRequests = toolTask.requests.length;
  await assert.rejects(runInplaceLifecycle({ ...toolTask.input, continuation: { instructions: "Continue" },
    task: { ...toolTask.input.task, reviewEvidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "inplace" } } }),
  /persisted Tools only launch basis does not match/);
  assert.equal(toolTask.requests.length, toolRequests);
});

test("#803 a continuation blocked by reviewer selection never acquires or publishes a replacement launch basis", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  assert.equal((await runInplaceLifecycle(f.input)).status, "reviewed");
  const basisPath = join(f.artifactDir, "baseline.json");
  await rm(basisPath);
  assert.ok(existsSync(join(f.artifactDir, "observed-tool-evidence.json")) && existsSync(join(f.artifactDir, "operation.json")), "prior execution evidence is retained");
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { captures++; throw new Error("injected acquisition fault"); });
  const requests = f.requests.length, prompts = (await f.captured()).length;
  const blocked = { ...f.input.config, review: { ...f.input.config.review!, subtaskReviewers: [{ source: "external" as const, id: "missing-reviewer" }] } };
  await assert.rejects(runInplaceLifecycle({ ...f.input, config: blocked, continuation: { instructions: "Continue" } }), /Blocked reviewer selection/);
  assert.equal(captures, 0, "no capture was attempted");
  assert.equal(f.requests.length, requests, "no executor turn was dispatched");
  assert.equal((await f.captured()).length, prompts);
  assert.equal(existsSync(basisPath), false, "no replacement basis was published");
  // With reviewer configuration repaired, the lost original basis is still refused.
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /could not be read/);
  assert.equal(captures, 0);
});

test("#803 a missing launch basis is never recovered while review-activity or terminal-result state survives", async (t) => {
  for (const survivor of ["review-activity.json", "result.json"]) {
    const f = await fixture(t, { toolOnly: false });
    assert.equal((await runInplaceLifecycle(f.input)).status, "reviewed");
    for (const name of ["baseline.json", "operation.json", "observed-tool-evidence.json", "review-activity.json", "result.json"]) {
      if (name !== survivor) await rm(join(f.artifactDir, name), { force: true });
    }
    assert.ok(existsSync(join(f.artifactDir, survivor)));
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => { captures++; return original(...args); });
    const requests = f.requests.length;
    await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /launch basis is missing while task evidence remains/);
    assert.equal(captures, 0, `no capture with surviving ${survivor}`);
    assert.equal(f.requests.length, requests, `no dispatch with surviving ${survivor}`);
    assert.equal(existsSync(join(f.artifactDir, "baseline.json")), false);
    t.mock.restoreAll();
  }
});

test("#803 a missing launch basis is never recovered while a review-cycle record or recovery basis survives", async (t) => {
  const others = ["baseline.json", "operation.json", "observed-tool-evidence.json", "review-activity.json", "result.json"];
  for (const survivor of ["cycle", "unpublished-cycle", "recovery"] as const) {
    const f = await fixture(t, { toolOnly: false, fallback: survivor === "recovery" });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
      // The recovery fixture's launch capture fails, so a real recovery basis is published.
      if (++captures === 1 && survivor === "recovery") throw new Error("launch capture unavailable");
      return original(...args);
    });
    await runInplaceLifecycle(f.input);
    for (const name of others) await rm(join(f.artifactDir, name), { force: true });
    const reviews = join(f.artifactDir, "reviews", "inplace");
    if (survivor === "recovery") {
      await rm(join(f.artifactDir, "reviews"), { recursive: true, force: true });
      assert.ok(existsSync(join(f.artifactDir, "snapshot-recovery", "baseline.json")));
    } else {
      await rm(join(f.artifactDir, "snapshot-recovery"), { recursive: true, force: true });
      const names = await readdir(reviews);
      assert.ok(names.includes("cycle-000001.json"), names.join(","));
      if (survivor === "unpublished-cycle") {
        for (const name of names) await rm(join(reviews, name));
        await writeFile(join(reviews, "cycle-000001.json.unpublished"), "{}\n");
      }
    }
    const capturesBefore = captures, requests = f.requests.length;
    await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /launch basis is missing while task evidence remains/);
    assert.equal(captures, capturesBefore, `no capture with a surviving ${survivor}`);
    assert.equal(f.requests.length, requests, `no dispatch with a surviving ${survivor}`);
    assert.equal(existsSync(join(f.artifactDir, "baseline.json")), false);
    t.mock.restoreAll();
  }
});

test("#803 a recovery basis beside a snapshot launch basis is refused before capture or dispatch", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  assert.equal((await runInplaceLifecycle(f.input)).status, "reviewed");
  await mkdir(join(f.artifactDir, "snapshot-recovery"));
  await writeFile(join(f.artifactDir, "snapshot-recovery", "baseline.json"), await readFile(join(f.artifactDir, "baseline.json"), "utf8"));
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => { captures++; return original(...args); });
  const requests = f.requests.length;
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /recovery basis survives beside a snapshot launch basis/);
  assert.equal(captures, 0); assert.equal(f.requests.length, requests);
});

test("#803 pre-dispatch cancellation after an earlier attempt's unverified child keeps ownership and records failed_critical", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  f.input.config.execution!.retryPolicy = { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxSameIncidentRepeats: 1 };
  const abort = new AbortController();
  let runs = 0;
  const adapter: ExecutorAdapter = { kind: "pi-model", toolEventObservability: { mode: "structured", description: "bounded test observations" },
    async run(request) {
      runs++;
      // A child starts and never reports a verified exit; the attempt then fails retryably.
      await request.onProcessStart?.({ pid: 2_147_483_000 });
      return { text: "", session: { adapter: "pi-model", id: "session" }, stdoutPath: "", stderrPath: "", code: 1, timedOut: false, aborted: false };
    },
  };
  let aborted = false;
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (aborted || stage !== "after_rename" || !path.endsWith("operation.json")) return;
    const record = JSON.parse(await readFile(path, "utf8")) as { attempts: unknown[] };
    if (record.attempts.length === 2) { aborted = true; abort.abort(new Error("cancelled during the next attempt record write")); }
  });
  try {
    await runInplaceLifecycle({ ...f.input, adapterFactory: () => adapter, signal: abort.signal });
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
  assert.equal(aborted, true);
  assert.equal(runs, 1, "the adapter is not dispatched again after cancellation");
  const operation = JSON.parse(await readFile(join(f.artifactDir, "operation.json"), "utf8")) as {
    state: string; owner?: { status: string }; incidents: Array<{ stage: string; terminalCode?: string }>;
  };
  assert.equal(operation.state, "failed_critical");
  assert.equal(operation.owner?.status, "active", "ownership is retained while the writer may be live");
  assert.equal(operation.incidents.at(-1)?.stage, "executor_shutdown");
  assert.equal(operation.incidents.at(-1)?.terminalCode, "recovery_state_corrupt_or_unverifiable");
});

test("#803 an intact snapshot launch basis paired with a captured Tools only policy is refused before capture or dispatch", async (t) => {
  const f = await fixture(t, { toolOnly: false });
  assert.equal((await runInplaceLifecycle(f.input)).status, "reviewed");
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => { captures++; return original(...args); });
  const requests = f.requests.length;
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" },
    task: { ...f.input.task, reviewEvidencePolicy: { toolOnly: true, snapshotFailureFallback: false, scope: "inplace" } } }),
  /snapshot launch basis does not match the task's captured Tools only/);
  assert.equal(captures, 0); assert.equal(f.requests.length, requests);
});

test("#803 cancellation during an awaited launch-failure warning is honored before the writer dispatches", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("injected acquisition fault"); });
    const abort = new AbortController();
    const result = await runInplaceLifecycle({ ...f.input, signal: abort.signal, onEvidenceWarning: async (message) => {
      f.warnings.push(message);
      abort.abort(new Error("cancelled while the warning was delivered"));
    } });
    assert.equal(result.status, "cancelled", result.error);
    assert.equal(f.warnings.length, 1);
    assert.equal(f.requests.length, 0, "the writer adapter never ran");
    assert.deepEqual(await f.captured(), []);
    assert.equal(await readFile(join(f.workspaceRoot, "SCRIPT"), "utf8"), "old script\n");
    t.mock.restoreAll();
  }
});

test("#803 failure reasons are single-line, bounded and redacted, never a stack", () => {
  const cause = Object.assign(new Error(`permission denied reading token=ghp_${"a".repeat(36)} ${"x".repeat(400)}\n    at secretFrame (internal.js:1:1)`), { code: "EACCES" });
  const reason = inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("Review-evidence workspace snapshot acquisition failed.", { cause }));
  assert.ok(reason.startsWith("EACCES: permission denied"), reason);
  assert.ok(reason.length <= 200);
  assert.doesNotMatch(reason, /ghp_a{36}|secretFrame|\n/);
  assert.equal(inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("Acquisition failed.")), "Acquisition failed.");
  const malformed = Object.assign(new Error("first line\rsecond line at hiddenFrame"), { code: "EIO\n    at codeFrame (x.js:1:1)" });
  const malformedReason = inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("wrapped", { cause: malformed }));
  assert.equal(malformedReason, "first line", "a malformed code is dropped and a bare CR ends the line");
  const codeOnly = Object.assign(new Error(""), { code: "ENOSPC" });
  assert.equal(inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("wrapped", { cause: codeOnly })), "ENOSPC");
  assert.equal(inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("outer line\u2028inner", { cause: Object.assign(new Error(""), { code: "bad code" }) })), "outer line");
  // A quoted value spanning lines loses its closing delimiter at the break, so
  // redaction must see the complete message before the first line is taken.
  const quoted = new Error('failed to read the evidence config token="first-fragment-value\nsecond-fragment-line"\n    at loadFrame (config.js:9:9)');
  const quotedReason = inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("Review-evidence workspace snapshot acquisition failed.", { cause: quoted }));
  assert.doesNotMatch(quotedReason, /first-fragment-value|second-fragment-line|loadFrame/, quotedReason);
  assert.match(quotedReason, /token="\[REDACTED\]"/, quotedReason);
  const pem = new Error("reader failed: -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\nAAAAAAAAAAAAAAAAAAAAAAAA\n-----END OPENSSH PRIVATE KEY-----\n    at pemFrame (io.js:2:2)");
  const pemReason = inPlaceEvidenceFailureReason(new ReviewEvidenceCaptureFailure("Review-evidence workspace snapshot acquisition failed.", { cause: pem }));
  assert.doesNotMatch(pemReason, /b3BlbnNzaC1rZXk|BEGIN OPENSSH|pemFrame/, pemReason);
});

test("#803 a review interrupted for steering consumes the first-assessment exception; qualifying steering still uses the normal gate", async (t) => {
  for (const qualifying of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback: true });
    t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("no snapshot available"); });
    f.setAction(async (request, n) => { if (qualifying && n === 2) await f.edit(request, scriptContent); });
    let steered = false;
    const result = await runInplaceLifecycle({ ...f.input, onLiveControl: (control) => {
      if (control?.adapter === "review-gate" && !steered) { steered = true; void control.steer("Revise the task", "steer-1"); }
    } });
    assert.equal(steered, true, "the first fallback review was interrupted for steering");
    assert.ok(f.requests.length >= 2 && f.requests[1]!.includes("Revise the task"), "the steered turn ran");
    if (qualifying) {
      assert.equal(result.status, "reviewed", result.error);
      assert.equal(result.reviewCycles.length, 1);
      assert.equal((await f.captured()).length, 1, "qualifying steering activity is reviewed through the normal gate");
    } else {
      assert.equal(result.status, "unreviewed", result.error);
      assert.equal(result.reviewCycles.length, 0);
      assert.ok((await f.captured()).length <= 1, "no second reviewer is launched for the steered turn");
      assert.equal(f.requests.length, 2);
      const activity = JSON.parse(await readFile(join(f.artifactDir, "review-activity.json"), "utf8"));
      assert.equal(activity.reviewAttempted, true, "the attempt is durable even without a cycle record");
      const priorPrompts = await f.captured();
      const continued = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue without changes" } });
      assert.equal(continued.status, "unreviewed", continued.error);
      assert.deepEqual(await f.captured(), priorPrompts, "capture failure alone cannot repeat the interrupted review on continuation");
    }
    t.mock.restoreAll();
  }
});

test("snapshot-preferring continuation retries capture and warns again without losing retained current-work content", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["error", "pass"] });
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { captures++; throw new Error("repeated acquisition failure"); });
  const stopped = await runInplaceLifecycle(f.input);
  assert.equal(stopped.status, "review_error"); assert.equal(captures, 2);
  f.input.config.review!.evidence!.snapshotFailureFallback = false;
  const resumed = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue with retained work" } });
  assert.equal(resumed.status, "reviewed", resumed.error);
  assert.equal(captures, 3); assert.equal(f.warnings.length, 3);
  assert.equal(resumed.evidenceMethod, "tool-only-fallback");
  await assertContent(resumed);
  assert.ok((await f.captured()).every((p) => p.includes("actual retained SCRIPT body 303")));
});

test("no-observation tool-only history stays reviewable after snapshot recovery and needs_changes", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["needs_changes", "pass"], opaque: true });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures === 1) throw new Error("initial snapshot unavailable");
    return original(...args);
  });
  f.setAction(async (_request, n) => { if (n === 1) await writeFile(join(f.workspaceRoot, "SCRIPT"), "earlier unobserved work\n"); });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.deepEqual(result.reviewCycles.map((cycle) => cycle.verdict), ["needs_changes", "pass"]);
  // The first cycle covers the interval the failed launch capture left
  // uncovered, so it stays the snapshot-failure fallback the delivered warning
  // named; only the recovered subsequent-work baseline reviews as a snapshot.
  assert.deepEqual(result.reviewCycles.map((cycle) => cycle.reviewOutput.evidenceMethod), ["tool-only-fallback", "snapshot"]);
  assert.ok(f.warnings.some((warning) => /WARNING: InPlace snapshot-failure fallback .*launch baseline capture failed \(initial snapshot unavailable\)/.test(warning)),
    "the fallback warning and the durable cycle agree for that interval");
  assert.equal(result.reviewCycles[1]!.changedSinceLaunch.length, 0, "the subsequent-work snapshot delta really is empty");
  const prompts = await f.captured();
  assert.equal(prompts.length, 2, "correction still reaches an ordinary reviewer");
  assert.ok(prompts.every((prompt) => prompt.includes("Worker claim turn 1")));
  assert.match(prompts[1]!, /subsequent work only/);
  assert.doesNotMatch(result.summary, /No workspace paths changed within the recorded bounded snapshot since launch/);
  const persisted = JSON.parse(await readFile(join(f.artifactDir, "observed-tool-evidence.json"), "utf8"));
  assert.equal(persisted.requiresReview, true);
});

test("an empty snapshot correction still validates unresolved feedback without structured observations", async (t) => {
  const f = await fixture(t, { toolOnly: false, verdicts: ["needs_changes", "pass"], opaque: true });
  f.setAction(async (_request, n) => {
    if (n === 1) await writeFile(join(f.workspaceRoot, "SCRIPT"), "unobserved edit\n");
    if (n === 2) await writeFile(join(f.workspaceRoot, "SCRIPT"), "old script\n");
  });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.deepEqual(result.reviewCycles.map((cycle) => cycle.verdict), ["needs_changes", "pass"]);
  assert.equal(result.reviewCycles[1]!.changedSinceLaunch.length, 0);
  assert.equal((await f.captured()).length, 2);
});

test("later fallback with a snapshot launch basis refuses settlement after required evidence disappears", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0, publications = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures > 1) throw new Error("later capture unavailable");
    return original(...args);
  });
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (stage === "after_rename" && path.endsWith("observed-tool-evidence.json") && ++publications === 3) await rm(path);
  });
  try {
    await assert.rejects(runInplaceLifecycle(f.input), /Persisted tool evidence .* is missing/);
    assert.equal(publications, 3, "checkpoint removed after the confirmation turn's publication");
    assert.equal((await f.captured()).length, 1, "a real reviewer ran before evidence loss");
    assert.equal(existsSync(join(f.artifactDir, "result.json")), false, "no reviewed outcome is published without required evidence");
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
});

test("preferred snapshot recovery starts a subsequent-work baseline and retains earlier tool evidence and coverage disclosure", async (t) => {
  const f = await fixture(t, { toolOnly: false, fallback: true });
  const original = capture.createWorkspaceSnapshot;
  let captures = 0, failLater = false;
  t.mock.method(capture, "createWorkspaceSnapshot", async (...args: Parameters<typeof original>) => {
    if (++captures <= 2) throw new Error("temporary capture failure");
    if (failLater) throw new Error(`distinct later capture failure ${captures}`);
    return original(...args);
  });
  f.setAction(async (request, n) => { if (n <= 3) await f.edit(request, scriptContent + `# turn ${n}\n`); });
  const result = await runInplaceLifecycle(f.input);
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(f.warnings.length, 2); assert.equal(result.reviewCycles.length, 3);
  assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
  assert.equal(result.reviewCycles[1]!.reviewOutput.evidenceMethod, "tool-only-fallback",
    "the interval ending at the first successful recovery keeps fallback provenance");
  assert.match((await f.captured())[1]!, /Review evidence method: Tools only \(snapshot-failure fallback\)/);
  assert.doesNotMatch((await f.captured())[1]!, /snapshotting was omitted|not captured under the selected Tools only method/);
  assert.equal(result.reviewCycles[2]!.reviewOutput.evidenceMethod, "snapshot");
  assert.match(result.reviewCycles[2]!.reviewOutput.evidenceCoverageNotice!, /subsequent work only/);
  const last = (await f.captured()).at(-1)!;
  assert.ok(last.includes("actual retained SCRIPT body 303")); assert.match(last, /Earlier work used Tools only/);
  const recovery = JSON.parse(await readFile(join(f.artifactDir, "snapshot-recovery", "baseline.json"), "utf8"));
  assert.equal(recovery.toolOnlyHistory, true);
  // Distinct post-recovery fallback warnings roll the bounded note ledger over;
  // the recovery marker must survive so later checkpoint loss stays refused.
  failLater = true;
  for (let index = 0; index < 22; index++) {
    await runInplaceLifecycle({ ...f.input, continuation: { instructions: `Continue ${index}` } });
  }
  const notes = JSON.parse(await readFile(join(f.artifactDir, "observed-tool-evidence.json"), "utf8")).reviewEvidenceNotes as string[];
  assert.ok(f.warnings.length > 22, "each post-recovery failure warned");
  assert.ok(notes.length >= 20 && notes.includes(TOOL_ONLY_HISTORY_NOTICE), "the recovery marker is not evicted by rolling warnings");
  failLater = false;
  const recoveryPath = join(f.artifactDir, "snapshot-recovery", "baseline.json");
  const savedRecovery = await readFile(recoveryPath, "utf8");
  // An intact subsequent-work recovery snapshot in the original launch slot is refused.
  const launchPath = join(f.artifactDir, "baseline.json");
  const savedLaunch = await readFile(launchPath, "utf8");
  await writeFile(launchPath, savedRecovery);
  const slotCaptures = captures, slotRequests = f.requests.length;
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /launch basis slot holds a subsequent-work recovery snapshot/);
  assert.equal(captures, slotCaptures); assert.equal(f.requests.length, slotRequests);
  await writeFile(launchPath, savedLaunch);
  await writeFile(recoveryPath, "{corrupt");
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /could not be read/);
  await writeFile(recoveryPath, savedRecovery);
  await rm(recoveryPath);
  const capturesBefore = captures, requestsBefore = f.requests.length;
  await assert.rejects(runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } }), /recovery snapshot basis is missing/);
  assert.equal(captures, capturesBefore, "no replacement recovery snapshot was captured");
  assert.equal(f.requests.length, requestsBefore, "no executor turn was dispatched");
});

test("continuation honors captured policy despite live settings change and verifies missing/corrupt/foreign persisted tool basis and evidence", async (t) => {
  const f = await fixture(t, { verdicts: ["error", "pass"] });
  const stopped = await runInplaceLifecycle(f.input);
  assert.equal(stopped.status, "review_error");
  f.input.config.review!.evidence!.inplaceToolOnly = false;
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("live policy must not override admission"); });
  const next = { ...f.input, baseline: stopped.baseline, continuation: { instructions: "Continue the same task" } };
  const basisPath = join(f.artifactDir, "baseline.json"), evidencePath = join(f.artifactDir, "observed-tool-evidence.json");
  const basis = await readFile(basisPath, "utf8"), evidence = await readFile(evidencePath, "utf8");
  await rm(basisPath); await assert.rejects(runInplaceLifecycle(next)); await writeFile(basisPath, basis);
  await writeFile(basisPath, basis.replace("tool-evidence-303", "foreign-task")); await assert.rejects(runInplaceLifecycle(next)); await writeFile(basisPath, basis);
  await rm(evidencePath); await assert.rejects(runInplaceLifecycle(next), /missing/); await writeFile(evidencePath, evidence);
  await writeFile(evidencePath, "{broken"); await assert.rejects(runInplaceLifecycle(next), /restored/); await writeFile(evidencePath, evidence);
  await rm(join(f.artifactDir, "operation.json"));
  await rm(evidencePath); await assert.rejects(runInplaceLifecycle(next), /missing/); await writeFile(evidencePath, evidence);
  await rm(basisPath); await assert.rejects(runInplaceLifecycle(next), /basis is missing/); await writeFile(basisPath, basis);
  const result = await runInplaceLifecycle(next);
  assert.equal(result.status, "reviewed", result.error); assert.equal(result.evidenceMethod, "tool-only");
});

test("required evidence write failure, cancellation and reviewer execution failure never become fallback approval", async (t) => {
  const f = await fixture(t, { fallback: true });
  setDurableWriteFaultInjectionForTesting((stage, path) => {
    if (stage === "before_rename" && path.endsWith("observed-tool-evidence.json")) throw new Error("required evidence publication refused");
  });
  try { await assert.rejects(runInplaceLifecycle(f.input), /required evidence/); }
  finally { setDurableWriteFaultInjectionForTesting(undefined); }
  assert.equal(f.requests.length, 0);
  const cancelled = await fixture(t, { fallback: true });
  const abort = new AbortController(); abort.abort();
  await assert.rejects(runInplaceLifecycle({ ...cancelled.input, signal: abort.signal }));
  assert.equal(cancelled.warnings.length, 0);
  const reviewerError = await fixture(t, { toolOnly: false, fallback: true, verdicts: ["error"] });
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("eligible capture fault, not reviewer approval"); });
  const result = await runInplaceLifecycle(reviewerError.input);
  assert.equal(result.status, "review_error"); assert.equal(result.reviewCycles[0]!.verdict, "error");
});

test("tool-only cancellation settlement retains bounded observations without any whole-root capture", async (t) => {
  const f = await fixture(t);
  const abort = new AbortController();
  t.mock.method(capture, "createWorkspaceSnapshot", async () => { throw new Error("whole-root cancellation capture forbidden"); });
  f.setAction(async (request) => { await f.edit(request, scriptContent); abort.abort(); });
  const result = await runInplaceLifecycle({ ...f.input, signal: abort.signal });
  assert.equal(result.status, "cancelled"); assert.equal(result.reviewCycles.length, 0);
  assert.match(result.attributionError!, /not captured under Tools only/);
  assert.match(JSON.stringify(await readObservedToolEvidence(f.artifactDir)), /actual retained SCRIPT body 303/);
});

test("required post-work publication stays blocking, while optional cycle publication/marker failures remain best-effort", async (t) => {
  const f = await fixture(t);
  let writes = 0;
  setDurableWriteFaultInjectionForTesting((stage, path) => {
    if (stage === "before_rename" && path.endsWith("observed-tool-evidence.json") && ++writes === 2) throw new Error("required post-work write fault");
  });
  try {
    const result = await runInplaceLifecycle(f.input);
    assert.equal(result.status, "executor_error"); assert.match(result.error!, /required post-work write fault/); assert.equal(result.reviewCycles.length, 0);
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
  const optional = await fixture(t);
  setDurableWriteFaultInjectionForTesting((stage, path) => {
    if (stage === "before_rename" && /cycle-\d+\.json(?:\.unpublished)?$/.test(path)) throw new Error("optional cycle publication fault");
  });
  try {
    const result = await runInplaceLifecycle(optional.input);
    assert.equal(result.status, "reviewed", result.error);
    assert.equal(result.reviewReport?.aggregate, "pass");
  } finally { setDurableWriteFaultInjectionForTesting(undefined); }
});

/** A capture that only ever ends when its own signal is aborted. */
function hangUntilAborted(options: capture.SnapshotOptions): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(options.signal!.reason);
    if (options.signal!.aborted) abort();
    else options.signal!.addEventListener("abort", abort, { once: true });
  });
}

test("#1200 an in-place launch capture that exceeds its budget never blocks the executor and follows the fallback setting", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback });
    // Long enough that the steps before the capture never use up the budget.
    f.input.config.reviewCaptureTimeoutMs = 500;
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", (cwd: string, options: capture.SnapshotOptions) => {
      captures++;
      return hangUntilAborted(options);
    });
    const result = await runInplaceLifecycle(f.input);
    assert.equal(result.status, fallback ? "reviewed" : "unreviewed", result.error);
    assert.equal(await readFile(join(f.workspaceRoot, "SCRIPT"), "utf8"), scriptContent, "the executor still ran");
    assert.equal((await f.captured()).length, fallback ? 1 : 0);
    assert.match(f.warnings[0]!, fallback
      ? /InPlace snapshot-failure fallback .*launch baseline capture failed \(Review checkpoint capture timed out after 500 ms\.\)/
      : /InPlace review disabled .*launch baseline capture failed \(Review checkpoint capture timed out after 500 ms\.\)/);
    const basis = JSON.parse(await readFile(join(f.artifactDir, "baseline.json"), "utf8"));
    assert.equal(basis.files, undefined, "no partial baseline is published");
    // Off never retries over unreviewed work; On retries recovery before its review.
    assert.equal(captures, fallback ? 2 : 1);
    t.mock.restoreAll();
    assert.equal(capture.createWorkspaceSnapshot, original);
  }
});

test("#1200 in-place after and recovery captures each get a fresh budget, and a late result is never adopted", async (t) => {
  for (const fallback of [false, true]) {
    const f = await fixture(t, { toolOnly: false, fallback, verdicts: fallback ? ["needs_changes", "pass"] : ["pass"] });
    f.input.config.reviewCaptureTimeoutMs = 600;
    f.setAction(async (request, n) => { if (n < 3) await f.edit(request, `${scriptContent}# revision ${n}\n`); });
    const original = capture.createWorkspaceSnapshot;
    let captures = 0;
    t.mock.method(capture, "createWorkspaceSnapshot", async (cwd: string, options: capture.SnapshotOptions) => {
      const late = await original(cwd, { ...options, signal: undefined });
      // The second capture completes, but only after its budget expired.
      if (++captures === 2) await new Promise((done) => setTimeout(done, 700));
      return late;
    });
    const result = await runInplaceLifecycle(f.input);
    const basis = JSON.parse(await readFile(join(f.artifactDir, "baseline.json"), "utf8"));
    assert.ok(Array.isArray(basis.files), "the original launch basis is preserved");
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0]!, /after executor turn 1 failed \(Review checkpoint capture timed out after 600 ms\.\)/);
    if (fallback) {
      assert.equal(result.status, "reviewed", result.error);
      assert.deepEqual(result.reviewCycles.map((cycle) => cycle.reviewOutput.evidenceMethod), ["tool-only-fallback", "snapshot"],
        "the correction captures again with its own budget");
    } else {
      assert.equal(result.status, "unreviewed", result.error);
      assert.deepEqual(await f.captured(), []);
      const resumed = await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } });
      assert.equal(resumed.status, "reviewed", resumed.error);
      assert.equal(resumed.evidenceMethod, "snapshot");
    }
    t.mock.restoreAll();
  }
  // Launch expiry followed by an available capture: ordinary subsequent-work recovery.
  const f = await fixture(t, { toolOnly: false, fallback: true });
  f.input.config.reviewCaptureTimeoutMs = 600;
  const original = capture.createWorkspaceSnapshot;
  let captures = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", (cwd: string, options: capture.SnapshotOptions) =>
    ++captures === 1 ? hangUntilAborted(options) : original(cwd, options));
  const recovered = await runInplaceLifecycle(f.input);
  assert.equal(recovered.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
  assert.equal(JSON.parse(await readFile(join(f.artifactDir, "snapshot-recovery", "baseline.json"), "utf8")).toolOnlyHistory, true);
});

test("#1200 a continuation discloses a timed-out pre-turn probe without replacing the launch basis", async t => {
  const f = await fixture(t, { toolOnly: false, fallback: true });
  const launch = await runInplaceLifecycle(f.input);
  const before = await readFile(join(f.artifactDir, "baseline.json"));
  assert.equal(launch.status, "reviewed", launch.error);
  f.input.config.reviewCaptureTimeoutMs = 600;
  const original = capture.createWorkspaceSnapshot;
  let calls = 0;
  t.mock.method(capture, "createWorkspaceSnapshot", (cwd: string, options: capture.SnapshotOptions) =>
    ++calls === 1 ? hangUntilAborted(options) : original(cwd, options));
  await runInplaceLifecycle({ ...f.input, continuation: { instructions: "Continue" } });
  assert.match(f.warnings.join("\n"), /timed out after 600 ms\. The pre-turn workspace delta is unknown/);
  assert.deepEqual(await readFile(join(f.artifactDir, "baseline.json")), before);
});

test("#1200 in-place cancellation and blocking failures stay distinct from an expired budget", async (t) => {
  for (const fallback of [false, true]) {
    const cancelled = await fixture(t, { toolOnly: false, fallback });
    const abort = new AbortController(), reason = new Error("cancelled during hanging capture");
    t.mock.method(capture, "createWorkspaceSnapshot", (cwd: string, options: capture.SnapshotOptions) => {
      setImmediate(() => abort.abort(reason));
      return hangUntilAborted(options);
    });
    await assert.rejects(runInplaceLifecycle({ ...cancelled.input, signal: abort.signal }), (error) => error === reason);
    assert.equal(cancelled.requests.length, 0); assert.equal(cancelled.warnings.length, 0);
    assert.equal(existsSync(join(cancelled.artifactDir, "baseline.json")), false);
    t.mock.restoreAll();

    // A programmer fault raised after expiry is not laundered into fallback.
    const faulty = await fixture(t, { toolOnly: false, fallback });
    // Long enough that the steps before the capture never use up the budget.
    faulty.input.config.reviewCaptureTimeoutMs = 500;
    t.mock.method(capture, "createWorkspaceSnapshot", async (_cwd: string, options: capture.SnapshotOptions) => {
      await assert.rejects(hangUntilAborted(options));
      throw new TypeError("programmer fault after expiry");
    });
    await assert.rejects(runInplaceLifecycle(faulty.input), (error: Error) => error instanceof ReviewEvidenceCaptureFailure
      && error.cause instanceof TypeError);
    assert.equal(faulty.requests.length, 0); assert.equal(faulty.warnings.length, 0);
    t.mock.restoreAll();

    // An ordinary I/O failure racing expiry stays eligible under its own reason.
    const io = await fixture(t, { toolOnly: false, fallback });
    io.input.config.reviewCaptureTimeoutMs = 500;
    t.mock.method(capture, "createWorkspaceSnapshot", async (_cwd: string, options: capture.SnapshotOptions) => {
      await assert.rejects(hangUntilAborted(options));
      throw Object.assign(new Error("disk fault"), { code: "EIO" });
    });
    assert.equal((await runInplaceLifecycle(io.input)).status, fallback ? "reviewed" : "unreviewed");
    assert.match(io.warnings[0]!, /launch baseline capture failed \(EIO: disk fault\)/);
    t.mock.restoreAll();
  }
});
