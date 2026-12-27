import assert from "node:assert/strict";
import { ChildProcess, execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import test, { mock } from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { captureWaveBase, readWaveCaptureRecord } from "../src/execution/wave-repository";
import { createWorkerWorktree } from "../src/execution/wave-worktrees";
import { runWaveWorkerLifecycle } from "../src/execution/wave-worker-lifecycle";
import { executeWave } from "../src/execution/wave-controller";
import type { ExecutorAdapter, ExecutorRequest } from "../src/execution/types";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { armReviewResponseExchange, beginAgentRun, createState, recordReviewerFeedback, rememberUserRequest, setReviewWindowCheckpointBaseline } from "../src/state";
import { captureWorkerReviewEvidencePolicy } from "../src/execution/review-evidence-policy";
import { effectiveReviewEvidenceSettings } from "../src/config";
import { MAX_OBSERVED_TOOL_EVENTS, recordObservedToolEventEvidence } from "../src/evidence";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { collectPausedReviewExchange, runReview } from "../src/review";
import { renderSubtaskEventCollapsed, setPiTuiHost } from "../src/message-expansion";
import { buildOrCopyRepository } from "./helpers/repository-copies";

const captureModule = require("../src/capture") as typeof import("../src/capture");
const reviewEvidence = require("../src/review-evidence") as typeof import("../src/review-evidence");
const waveCommits = require("../src/execution/wave-commits") as typeof import("../src/execution/wave-commits");
const factory = require("../src/execution/adapters/factory") as typeof import("../src/execution/adapters/factory");
const exec = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env: gitEnv })).stdout.trim();
const task = { title: "Observed SCRIPT", instructions: "Update SCRIPT; REPORT is an independent generator output.", acceptanceCriteria: ["SCRIPT retains the requested content"] };
const reviewer = String.raw`
const fs=require('node:fs'), path=require('node:path'); let prompt='';
process.stdin.setEncoding('utf8'); process.stdin.on('data',s=>prompt+=s); process.stdin.on('end',()=>{
 const root=process.env.PI_REVIEW_GATE_BUNDLE_DIR;
 const review=fs.readdirSync(path.join(root,'reviews')).filter(s=>/^\d+$/.test(s)).sort().at(-1);
 const dir=path.join(root,'reviews',review); const text=p=>fs.readFileSync(path.join(dir,p),'utf8');
 const evidence=JSON.parse(text('evidence.json')); const md=text('evidence.md');
 fs.appendFileSync(process.env.PROOF,JSON.stringify({prompt,evidence,md,request:text('request.md'),patch:text('patch.diff')})+'\n');
 if(process.env.REVIEW_ERROR==='1') { process.exitCode=1; return; }
 // #831 regression gate: this reviewer only passes a correction once the SAME
 // verification command and its observed result appear both in the invocation's
 // evidence.json and in the latest exchange's tool-events.json.
 if(process.env.REQUIRE_VERIFICATION==='1') {
   const rd=p=>JSON.parse(fs.readFileSync(p,'utf8'));
   const ex=path.join(root,'exchanges');
   const latest=fs.existsSync(ex)?fs.readdirSync(ex).filter(s=>/^\d+$/.test(s)).sort().at(-1):undefined;
   const exchange=latest?rd(path.join(ex,latest,'tool-events.json')):[];
   const has=(l,phase,m)=>l.some(e=>e.phase===phase&&String(e.summary).includes(m));
   const pair=l=>has(l,'tool_call','VERIFY-831-CMD')&&has(l,'tool_result','VERIFY-831-OUT');
   const asked=Number(review)<=1, ok=!asked&&pair(evidence.events||[])&&pair(exchange);
   process.stdout.write(JSON.stringify({verdict:ok?'pass':'needs_changes',summary:asked?'VERIFY-831-REQUEST: run the verification command and report the VERIFY-831-OUT marker in your report.':ok?'observed the requested verification command and result':'the retained evidence still lacks the requested verification command and result',findings:[]}));
   return;
 }
 const verdict=process.env.REVIEW_NEEDS_CHANGES==='1' && Number(review)<=2 ? 'needs_changes' : 'pass';
 process.stdout.write(JSON.stringify({verdict,summary:'assessed retained evidence',findings:[]}));
});`;
function config(root: string, extra: Record<string, unknown> = {}): ReviewGateConfig {
  return normalizeConfig({ enabled: true, retainBundles: "always",
    youShouldKnow: { enabled: false },
    review: { primaryEnabled: true, subtaskEnabled: true, reviewLandedChanges: true,
      primaryReviewers: [], subtaskReviewers: [{ source: "external", id: "reviewer" }], ...extra },
    externalAgents: {
      executor: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["unused"] } },
      reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e", reviewer], env: { PROOF: join(root, "proof.jsonl") }, timeoutMs: 10_000 } },
    },
    execution: { maxWorkers: 1, subtaskNotifications: "quiet", workerResources: { worker: { selection: { source: "external", id: "executor" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "worker" }], research: [] }, retryPolicy: { maxRetries: 0, maxSameIncidentRepeats: 0, baseDelayMs: 0, maxDelayMs: 0, jitter: false } },
  });
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "wave-evidence-"));
  try {
    const source = join(root, "source"); await mkdir(source);
    await buildOrCopyRepository("source", source, async () => {
      await git(source, "init", "-q"); await writeFile(join(source, "SCRIPT"), "before\n");
      await git(source, "add", "."); await git(source, "commit", "-qm", "fixture");
    });
    const capture = await captureWaveBase({ cwd: source, waveId: "evidence-wave", artifactDir: root, maxSnapshotBytes: 1_000_000 });
    const worktree = await createWorkerWorktree(capture, "observed");
    return { root, source, capture, worktree, artifactDir: join(capture.waveRoot, "artifacts", "observed") };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}
function installAdapter(action: (request: ExecutorRequest, turn: number) => Promise<void>) {
  let turns = 0;
  const feedback: string[] = [];
  const adapter: ExecutorAdapter = {
    kind: "pi-model", toolEventObservability: { mode: "structured", description: "synthetic adapter structured observations" },
    async run(request) {
      feedback.push(request.prompt); await action(request, ++turns);
      return { text: "Implemented SCRIPT; REPORT is independent context, not an observed action.", session: { adapter: "pi-model", id: "synthetic-session" }, stdoutPath: "", stderrPath: "", code: 0, aborted: false, timedOut: false };
    },
  };
  mock.method(factory, "createExecutorAdapter", () => adapter);
  return { turns: () => turns, feedback };
}
async function observedWrite(request: ExecutorRequest, content: string) {
  request.onToolObservation?.({ stage: "start", toolName: "write", toolInput: { path: "SCRIPT", content } });
  await writeFile(join(request.cwd, "SCRIPT"), content);
  request.onToolObservation?.({ stage: "end", toolName: "write", toolInput: { path: "SCRIPT", content }, result: "written" });
}
async function proof(root: string): Promise<Array<{ prompt: string; md: string; evidence: { events: unknown[]; toolObservationsTruncated?: boolean; requiresReview?: boolean; externalObservationRevision?: number; candidates: Array<{ path: string; baseline?: string; afterSnapshot?: { content?: string } }> }; request: string; patch: string }>> {
  return (await readFile(join(root, "proof.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
}

test("automatic Tools only retains a confirmed unreviewed landing across a pause without fabricating tool calls", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root, { primaryReviewers: [{ source: "external", id: "reviewer" }], reviewLandedChanges: true, evidence: { primaryToolOnly: true } });
    const state = createState();
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: f.source, capturedAt: new Date().toISOString() });
    const window = state.reviewWindow!;
    const ledger = new ParentCheckpointLedger({ config: () => cfg, state: () => state, cwd: () => f.source,
      associationsSnapshot: () => { throw new Error("Tool bases must not compose checkpoint owners."); }, addActivityContext: () => {},
    });
    await writeFile(join(f.source, "LANDED"), "unreviewed landing content\n");
    await ledger.checkpointParent(window.id, window.baseline, undefined, f.source, ["LANDED"], { taskId: "landing-task" }, { reviewed: false, detail: "unreviewed" });
    const input = { cwd: f.source, config: cfg, evidence: window.evidence, window };
    await collectPausedReviewExchange(input);
    assert.equal(window.activeExchange, undefined);
    beginAgentRun(state);
    const result = await runReview({ ...input, request: "Review the landing", before: window.baseline!, requireNewToolActivity: true });
    assert.equal(result.result?.verdict, "pass");
    assert.match(result.evidenceCoverageNotice ?? "", /No structured tool observations/);
    assert.deepEqual(window.evidence.events, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

for (const scenario of [
  { mode: "observation", reviewed: false, includeLanded: true, assess: true },
  { mode: "deferred", reviewed: false, includeLanded: true, assess: true },
  { mode: "observation", reviewed: true, includeLanded: true, assess: false },
  { mode: "observation", reviewed: false, includeLanded: false, assess: false },
] as const) {
  test(`Primary tool parent full-ledger landing: ${scenario.mode}, reviewed=${scenario.reviewed}, policy=${scenario.includeLanded}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root, { primaryReviewers: [{ source: "external", id: "reviewer" }], reviewLandedChanges: scenario.includeLanded, evidence: { primaryToolOnly: true } });
      if (scenario.mode === "deferred") cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
      const state = createState(); rememberUserRequest(state, "Review parent work and required unreviewed landings"); beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: f.source, capturedAt: new Date().toISOString() });
      const window = state.reviewWindow!;
      for (let index = 0; index < MAX_OBSERVED_TOOL_EVENTS; index++) {
        recordObservedToolEventEvidence({ state: window.evidence, cwd: f.source, selectedRoot: f.source, adapter: "pi-model", stage: "start",
          toolName: index === 0 ? "write" : "opaque", toolInput: index === 0 ? { path: "SCRIPT" } : {} });
      }
      const assess = () => runReview({ cwd: f.source, request: "Assess retained Primary evidence and landing context.", before: window.baseline!, config: cfg, evidence: window.evidence, window });
      const prior = await assess(); assert.ok(prior.result); assert.ok(prior.reviewedBaseline);
      recordReviewerFeedback(state, { result: prior.result, reviewSequence: prior.reviewSequence, source: "automatic", disposition: scenario.mode === "deferred" ? "sent_at_cap" : "sent_for_observation" });
      armReviewResponseExchange(state, prior.reviewedBaseline);
      const active = window.activeExchange!;
      assert.equal(active.reviewResponseMode, scenario.mode);
      assert.equal(active.evidenceEventStart, MAX_OBSERVED_TOOL_EVENTS);
      const { reviewResponseMode: _priorMode, ...priorMetadata } = active;
      const events = structuredClone(window.evidence.events);
      await writeFile(join(f.source, "LANDED"), "unreviewed landing content\n");
      const ledger = new ParentCheckpointLedger({ config: () => cfg, state: () => state, cwd: () => f.source,
        associationsSnapshot: () => { throw new Error("Tool bases must not compose or save checkpoint owners."); }, addActivityContext: () => {},
      });
      await ledger.checkpointParent(window.id, window.baseline, undefined, f.source, ["LANDED"], { taskId: "landing-task" }, { reviewed: scenario.reviewed, detail: scenario.reviewed ? "subtask review passed" : "subtask completed unreviewed" });
      const { reviewResponseMode: landingMode, ...landingMetadata } = active;
      const result = await assess();
      const invocations = await proof(f.root);
      if (scenario.assess) {
        assert.ok(result.result, `required landing assessment was skipped: ${result.noReviewReason}`);
        assert.equal(result.evidenceMethod, "tool-only");
        assert.equal(invocations.length, 2, "an actual reviewer child must assess the landing note");
        assert.match(invocations[1]!.md, /landing-task.*landed without established successful subtask review/);
        assert.match(invocations[1]!.md, /LANDED/);
        assert.match(invocations[1]!.prompt, /landing bookkeeping, not observed tool actions or exact-snapshot certification/);
        assert.equal(landingMode, undefined, "clear only the unchanged-response classification");
      } else {
        assert.equal(result.noReviewReason, "unchanged_review_response");
        assert.equal(invocations.length, 1, "reviewed or excluded landings must not invent another assessment");
        assert.equal(landingMode, scenario.mode);
      }
      assert.deepEqual(landingMetadata, priorMetadata, "keep baseline, exchange offsets, and causal review metadata");
      assert.deepEqual(window.evidence.events, events, "landing bookkeeping must not fabricate or replay tool observations");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const later of ["report", "same-path", "unknown-scope"] as const) {
  test(`actual isolated tool-only lifecycle: ${later} confirmation identity`, async () => {
    const f = await fixture();
    try {
      mock.method(captureModule, "createWorkspaceSnapshot", () => { throw new Error("Direct tool-only must not take a full-root REVIEW-EVIDENCE snapshot"); });
      const adapter = installAdapter(async (request, turn) => {
        assert.ok(turn < 5, "no REPORT-only review churn");
        request.onToolObservation?.({ stage: "end", toolName: "imageView", identityOnly: true, observationId: `image-${turn}` });
        if (turn === 1 || (turn === 2 && later === "same-path")) await observedWrite(request, `SCRIPT-${turn}\n`);
        if (turn === 2 && later === "unknown-scope") {
          request.onToolObservation?.({ stage: "start", toolName: "opaque", toolInput: { body: "x".repeat(501) } });
        }
        // Independent process: deliberately bypass the observation transport.
        await exec(process.execPath, ["-e", "require('fs').appendFileSync('REPORT','INDEPENDENT-REPORT\\n')"], { cwd: request.cwd });
      });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: true, snapshotFailureFallback: false } }, config: config(f.root) });
      assert.equal(result.status, "accepted");
      // #754: only a positive write re-arms a tool-method pass; an unknown,
      // incomplete observation stays quiet like REPORT-only drift.
      const rereview = later === "same-path";
      assert.equal(result.reviewCycles.length, rereview ? 2 : 1);
      assert.equal(adapter.turns(), rereview ? 3 : 2);
      const inputs = await proof(f.root);
      assert.match(inputs[0]!.md, /imageView id=image-1 OUTCOME NOT REPORTED: \[payload not captured; identity only; outcome not reported\]/);
      assert.equal(inputs[0]!.evidence.candidates.find(c => c.path === "SCRIPT")?.afterSnapshot?.content, "SCRIPT-1\n");
      for (const input of inputs) {
        assert.match(input.prompt, /SCRIPT-1/); assert.match(input.md, /SCRIPT-1|SCRIPT-2/);
        assert.equal(input.evidence.candidates.some(c => c.path === "REPORT"), false);
        assert.doesNotMatch(input.patch, /INDEPENDENT-REPORT/);
        assert.match(input.request, /Tools only/);
      }
      assert.match(adapter.feedback[1]!, /NOT certification of an exact workspace snapshot/);
      assert.notEqual(result.acceptedCommitSha, result.reviewCycles.at(-1)!.candidateCommit, "REPORT confirmation changes landing identity without pretending that tree was reviewed");
      assert.equal(await git(f.capture.repositoryPath, "rev-parse", result.acceptedRef!), result.acceptedCommitSha);
      assert.match(await git(f.capture.repositoryPath, "show", `${result.acceptedCommitSha}:REPORT`), /INDEPENDENT-REPORT/);
      const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
      assert.equal(durable.evidenceMethod, "tool-only"); assert.match(durable.summary, /not exact-snapshot certified/);
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("#754 full event ledger still invokes a second actual reviewer for a same-tree known write confirmation observation", async () => {
  const f = await fixture();
  try {
    const adapter = installAdapter(async (request, turn) => {
      assert.ok(turn <= 3, "the second pass must settle without a review loop");
      if (turn === 1) {
        await observedWrite(request, "SCRIPT-FULL-LEDGER\n");
        for (let index = 2; index < MAX_OBSERVED_TOOL_EVENTS; index++) {
          request.onToolObservation?.({ stage: "start", toolName: "opaque", toolInput: {} });
        }
      } else if (turn === 2) {
        // A known write call that leaves the tree identical still qualifies.
        request.onToolObservation?.({ stage: "start", toolName: "write", toolInput: { path: "SCRIPT", content: "SCRIPT-FULL-LEDGER\n" } });
      }
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: true, snapshotFailureFallback: false } }, config: config(f.root) });
    assert.equal(result.status, "accepted", result.error);
    assert.equal(adapter.turns(), 3);
    assert.deepEqual(result.reviewCycles.map(cycle => cycle.verdict), ["pass", "pass"]);
    assert.equal(result.reviewCycles[1]!.candidateTreeSha, result.reviewCycles[0]!.candidateTreeSha, "the second write left the tree identical");
    assert.notEqual(result.reviewCycles[0]!.toolReviewIdentity, result.reviewCycles[1]!.toolReviewIdentity);
    assert.ok(result.reviewCycles[1]!.externalObservationRevision! > result.reviewCycles[0]!.externalObservationRevision!);
    const invocations = await proof(f.root);
    assert.equal(invocations.length, 2, "the real reviewer child must run again, not an empty shared-gate result");
    assert.equal(invocations[0]!.evidence.events.length, MAX_OBSERVED_TOOL_EVENTS);
    // #831: the execute ledger now rolls inside the same admitted window
    // instead of freezing at the first 200 events. The second review still
    // carries exactly the admitted count — no enlarged cap and no synthetic or
    // replayed event — with the oldest attribution-free observation replaced by
    // the genuinely new observation rather than discarded.
    const rolling = invocations[1]!.evidence.events as Array<{ sequence: number; phase: string; summary: string; candidatePaths: string[] }>;
    assert.equal(rolling.length, MAX_OBSERVED_TOOL_EVENTS, "the admitted event count never grows across cycles");
    assert.equal(rolling[0]!.sequence, 1, "the oldest attribution-bearing observation is retained");
    assert.equal(rolling.some(event => event.sequence === 3), false, "the oldest attribution-free observation is evicted first");
    assert.equal(rolling.at(-1)!.sequence, MAX_OBSERVED_TOOL_EVENTS + 1, "the new observation is retained, not discarded");
    assert.ok(rolling.every((event, index) => index === 0 || event.sequence > rolling[index - 1]!.sequence), "retained events stay ordered across the gap");
    assert.equal(invocations[1]!.evidence.toolObservationsTruncated, true);
    assert.match(invocations[1]!.md, /additional observations were omitted/);
    assert.equal(invocations[1]!.evidence.candidates.find(candidate => candidate.path === "SCRIPT")?.afterSnapshot?.content, "SCRIPT-FULL-LEDGER\n");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

// #831: production-path regression. A real isolated wave-worker lifecycle, a
// real structured adapter callback feeding the real recorder, and the real
// generic reviewer child consuming the generated bundle. Exchange 1 fills the
// admitted 200-event window exactly; the correction then runs a real local
// deterministic verification child and reports it as an observed command and
// result. The reviewer only passes once it sees that current pair.
// `attribution` saturates the earlier window with path-bearing observations, so
// the correction's own command is the only attribution-free event in the ledger:
// eviction must still come from the earlier exchange, never from the current one.
for (const prior of ["filler", "attribution"] as const) {
test(`isolated execute correction gets its own recent evidence after the first exchange fills the event window: ${prior} prior events`, async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root);
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REQUIRE_VERIFICATION: "1" };
    const adapter = installAdapter(async (request, turn) => {
      assert.ok(turn <= 3, "the corrected worker must settle without a review loop");
      if (turn === 1) {
        await observedWrite(request, "SCRIPT-831\n");
        // Exactly fill the admitted window.
        for (let index = 2; index < MAX_OBSERVED_TOOL_EVENTS; index++) {
          request.onToolObservation?.(prior === "filler"
            ? { stage: "start", toolName: "opaque", toolInput: {} }
            : { stage: "start", toolName: "write", toolInput: { path: "SCRIPT" } });
        }
      }
      if (turn === 2) {
        // Real local deterministic verification child: it reads SCRIPT, asserts
        // its actual bytes, and only then prints the expected marker.
        const verifyScript = "const t=require('node:fs').readFileSync('SCRIPT','utf8');"
          + "if(t!=='SCRIPT-831\\n'){process.stderr.write('SCRIPT-831-MISMATCH');process.exit(1);}"
          + "process.stdout.write(process.env.VERIFY_OUT)";
        const command = `node -e ${JSON.stringify(verifyScript)} # VERIFY-831-CMD`;
        request.onToolObservation?.({ stage: "start", toolName: "bash", toolInput: { command }, observationId: "verify-831" });
        const verification = await exec(process.execPath, ["-e", verifyScript], {
          cwd: request.cwd, env: { ...process.env, VERIFY_OUT: "VERIFY-831-OUT" },
        });
        request.onToolObservation?.({
          stage: "end", toolName: "bash", toolInput: { command }, observationId: "verify-831",
          result: `${verification.stdout} verified; token: VERIFY-831-SECRET`, isError: false,
        });
      }
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: true, snapshotFailureFallback: false } }, config: cfg, maxCorrectionCycles: 1 });
    assert.equal(result.status, "accepted", `${result.status}: ${result.error ?? result.summary}`);
    assert.equal(adapter.turns(), 3);
    assert.deepEqual(result.reviewCycles.map(cycle => cycle.verdict), ["needs_changes", "pass"]);
    assert.match(result.reviewCycles[0]!.reviewOutput.result!.summary, /VERIFY-831-REQUEST/);
    const invocations = await proof(f.root);
    assert.equal(invocations.length, 2, "the actual reviewer child assessed the correction bundle");
    // Neither bundle exceeds the shared admitted count.
    assert.equal(invocations[0]!.evidence.events.length, MAX_OBSERVED_TOOL_EVENTS);
    assert.equal(invocations[1]!.evidence.events.length, MAX_OBSERVED_TOOL_EVENTS, "the correction bundle never exceeds the admitted event limit");
    const events = invocations[1]!.evidence.events as Array<{ sequence: number; phase: string; summary: string; adapter?: string; observationId?: string; candidatePaths: string[] }>;
    // The correction's own command AND result reached the reviewer, in order,
    // with their provenance, and earlier attribution survived in the same slots.
    const call = events.find(event => event.phase === "tool_call" && event.summary.includes("VERIFY-831-CMD"));
    const out = events.find(event => event.phase === "tool_result" && event.summary.includes("VERIFY-831-OUT"));
    assert.ok(call && out, "the reviewer bundle carries the current verification command and result");
    assert.ok(call!.sequence < out!.sequence);
    assert.equal(call!.observationId, "verify-831");
    assert.equal(out!.observationId, call!.observationId, "the retained pair keeps one observed call identity");
    assert.ok(events.every(event => event.adapter !== undefined), "retained events keep their adapter provenance");
    assert.ok(events.every((event, index) => index === 0 || event.sequence > events[index - 1]!.sequence), "chronological order is retained");
    assert.ok(events.some(event => event.candidatePaths.includes("SCRIPT")), "earlier attribution stays available");
    // Eviction always came from the earlier exchange: the correction's own
    // command and result are the newest retained pair in both shapes.
    const sequences = events.map(event => event.sequence);
    assert.deepEqual(sequences.slice(-2), [MAX_OBSERVED_TOOL_EVENTS + 1, MAX_OBSERVED_TOOL_EVENTS + 2], "the current exchange's command and result both survive");
    if (prior === "filler") {
      assert.equal(sequences[0], 1, "the oldest attribution-bearing observation survives");
      assert.equal(sequences.includes(3), false, "the oldest attribution-free observation is evicted first");
    } else {
      assert.equal(sequences[0], 3, "earlier observations are evicted oldest-first even when every one of them carries attribution");
      assert.equal(sequences.includes(1) || sequences.includes(2), false);
    }
    // Candidate prestate/after-state policy is unchanged for that attribution.
    const script = invocations[1]!.evidence.candidates.find(candidate => candidate.path === "SCRIPT");
    assert.equal(script?.baseline, "unverified");
    assert.equal(script?.afterSnapshot?.content, "SCRIPT-831\n");
    // Redaction is unchanged on the newly retained evidence.
    const bundle = `${JSON.stringify(invocations[1]!.evidence)}\n${invocations[1]!.md}`;
    assert.doesNotMatch(bundle, /VERIFY-831-SECRET/);
    assert.match(bundle, /\[REDACTED\]/);
    // Sticky truncation and its current wording. #754: overflow and an unknown
    // verification command never advance the positive-write revision.
    assert.equal(invocations[1]!.evidence.toolObservationsTruncated, true);
    assert.equal(invocations[1]!.evidence.requiresReview, true, "the earlier positive write still requires review");
    assert.match(invocations[1]!.md, /additional observations were omitted/);
    assert.equal(result.reviewCycles[1]!.externalObservationRevision, result.reviewCycles[0]!.externalObservationRevision);
    // The durable ledger stays bounded and strictly ordered with gaps.
    const durable = JSON.parse(await readFile(join(f.artifactDir, "observed-tool-evidence.json"), "utf8")) as { events: Array<{ sequence: number }>; nextSequence: number; requiresReview: boolean; toolObservationsTruncated: boolean };
    assert.equal(durable.events.length, MAX_OBSERVED_TOOL_EVENTS);
    assert.equal(durable.requiresReview, true);
    assert.equal(durable.toolObservationsTruncated, true);
    assert.ok(durable.events.every((event, index) => index === 0 || event.sequence > durable.events[index - 1]!.sequence));
    assert.ok(durable.events.at(-1)!.sequence < durable.nextSequence);
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});
}

test("tool-only re-reviews an observed SCRIPT restoration even when the normalized candidate returns to base", async () => {
  const f = await fixture();
  try {
    const adapter = installAdapter(async (request, turn) => {
      if (turn <= 2) await observedWrite(request, turn === 1 ? "SCRIPT-edited\n" : "before\n");
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: true, snapshotFailureFallback: false } }, config: config(f.root) });
    assert.equal(result.status, "accepted"); assert.equal(result.reviewCycles.length, 2); assert.equal(adapter.turns(), 3);
    assert.equal(await git(f.capture.repositoryPath, "show", `${result.acceptedCommitSha}:SCRIPT`), "before");
    assert.equal((await proof(f.root))[1]!.evidence.candidates.find(c => c.path === "SCRIPT")?.afterSnapshot?.content, "before\n");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

for (const correction of ["none", "unknown", "same-content-write"] as const) {
  test(`tool-method correction progress: ${correction}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root);
      cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
      installAdapter(async (request, turn) => {
        assert.ok(turn < 5);
        if (turn === 1 || (turn === 2 && correction === "same-content-write")) await observedWrite(request, "SAME-SCRIPT\n");
        if (turn === 2 && correction === "unknown") request.onToolObservation?.({ stage: "start", toolName: "opaque", toolInput: { body: "x".repeat(501) } });
        await exec(process.execPath, ["-e", "require('fs').appendFileSync('REPORT','independent\\n')"], { cwd: request.cwd });
      });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: true, snapshotFailureFallback: false } }, config: cfg, maxCorrectionCycles: 3 });
      assert.equal(result.status, correction === "none" ? "no_progress" : "accepted");
      assert.equal(result.reviewCycles.length, correction === "none" ? 2 : 3);
      if (correction === "same-content-write") {
        // #754: the second same-tree known write is a positive write too.
        assert.notEqual(result.reviewCycles[0]!.toolReviewIdentity, result.reviewCycles[1]!.toolReviewIdentity);
        assert.ok(result.reviewCycles[1]!.externalObservationRevision! > result.reviewCycles[0]!.externalObservationRevision!);
      } else if (correction === "unknown") {
        // A retained check-like observation is a new contribution (#538), but
        // never a positive write: the write identity and revision stay put.
        assert.equal(result.reviewCycles[0]!.toolReviewIdentity, result.reviewCycles[1]!.toolReviewIdentity);
        assert.equal(result.reviewCycles[1]!.externalObservationRevision, result.reviewCycles[0]!.externalObservationRevision);
      } else {
        // #538: the tool-method repeat is a recoverable no-progress pause with
        // the configured budget disclosed as not exhausted, never a cap claim.
        assert.equal(result.error, "No progress detected.");
        assert.match(result.summary, /assessed the same contribution as the previous review/);
        assert.match(result.summary, /Correction budget not exhausted: 1\/3 used/);
        assert.equal(result.acceptedRef, undefined);
      }
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const toolOnly of [false, true]) for (const withDelta of toolOnly ? [false] : [false, true]) {
  test(`#754 isolated ${toolOnly ? "tool-only" : "snapshot"} unknown command ${withDelta ? "with" : "without"} a tree delta`, async () => {
    const f = await fixture();
    try {
      const command = "fixture-unknown --flag";
      const adapter = installAdapter(async (request, turn) => {
        if (turn !== 1) return;
        request.onToolObservation?.({ stage: "start", toolName: "bash", toolInput: { command } });
        if (withDelta) await writeFile(join(request.cwd, "PRODUCED"), "produced by an unknown command\n");
        request.onToolObservation?.({ stage: "end", toolName: "bash", toolInput: { command }, result: "ok" });
      });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly, snapshotFailureFallback: false } }, config: config(f.root) });
      if (!withDelta) {
        // Neither a positive write nor a tree delta: the idle no-change gate holds.
        assert.equal(result.status, "no_changes", result.error);
        assert.equal(result.reviewCycles.length, 0);
        assert.equal(adapter.turns(), 1);
        return;
      }
      // The real tree delta independently requires review before landing.
      assert.equal(result.status, "accepted", result.error);
      assert.equal(result.reviewCycles.length, 1);
      assert.equal(adapter.turns(), 2, "one pass confirmation, no post-pass review spam");
      assert.match((await proof(f.root))[0]!.patch, /PRODUCED/);
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("#754 isolated snapshot: a known write that leaves the tree at base still reaches the reviewer", async () => {
  const f = await fixture();
  try {
    const adapter = installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "before\n"); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: false } }, config: config(f.root) });
    // The passed no-delta candidate never pins a landing ref.
    assert.equal(result.status, "no_changes", result.error);
    assert.equal(result.reviewCycles.length, 1);
    assert.equal(result.acceptedRef, undefined);
    assert.equal(adapter.turns(), 2);
    assert.equal((await proof(f.root)).length, 1, "the real reviewer assessed the unchanged known write");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#754 isolated snapshot: first and second same-tree known writes both qualify; later reads stay quiet", async () => {
  const f = await fixture();
  try {
    const adapter = installAdapter(async (request, turn) => {
      assert.ok(turn <= 3, "no post-pass review spam");
      if (turn <= 2) await observedWrite(request, "SCRIPT-SAME\n");
      if (turn === 3) request.onToolObservation?.({ stage: "end", toolName: "read", toolInput: { path: "SCRIPT" }, result: "SCRIPT-SAME\n" });
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: false } }, config: config(f.root) });
    assert.equal(result.status, "accepted", result.error);
    assert.deepEqual(result.reviewCycles.map(cycle => cycle.verdict), ["pass", "pass"]);
    assert.equal(adapter.turns(), 3);
    const [first, second] = result.reviewCycles;
    assert.equal(second!.candidateTreeSha, first!.candidateTreeSha, "the second write left the tree identical");
    assert.ok(second!.externalObservationRevision! > first!.externalObservationRevision!, "the same-tree write moved the positive-write revision");
    assert.equal((await proof(f.root)).length, 2);
    assert.equal(result.acceptedCommitSha, second!.candidateCommit, "landing stays tied to the passed candidate");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

// A real git diff child fails only the evidence acquisition command. Parent,
// candidate/checkpoint, construction, and landing plumbing remain real.
// An optional `tamper` moves the given ref to the given commit just before the
// refusal, so an independent identity gate observes a suspect candidate. With
// `hold`, the first post-refusal cycle-alias identity read creates `held` and
// blocks until `release` exists, holding the settlement checks open.
async function diffRefusal(root: string, tamper?: { ref: string; to: string }, hold = false) {
  const original = (await exec("which", ["git"])).stdout.trim();
  const bin = join(root, "bin"); await mkdir(bin);
  const marker = join(root, "refuse-evidence"); await writeFile(marker, "yes");
  const tamperLine = tamper ? `'${original}' update-ref '${tamper.ref}' '${tamper.to}' || exit 91; ` : "";
  const refused = join(root, "refused"), held = join(root, "held"), release = join(root, "release");
  const holdLines = hold
    ? `if [ "$1" = rev-parse ] && [ "$2" = --verify ] && [ -f '${refused}' ] && [ ! -f '${release}' ]; then case "$3" in */review-candidates/*) : > '${held}'; while [ ! -f '${release}' ]; do sleep 0.05; done;; esac; fi\n`
    : "";
  await writeFile(join(bin, "git"), `#!/bin/sh\n${holdLines}if [ "$1" = diff ] && [ "$2" = --raw ] && [ "$3" = -z ] && [ "$4" = --no-renames ] && [ -f '${marker}' ]; then ${tamperLine}: > '${refused}'; exec '${process.execPath}' -e "process.stdout.write('x'.repeat(70*1024*1024))"; fi\nexec '${original}' "$@"\n`); await chmod(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return marker;
}
for (const fallback of [false, true]) {
  test(`actual isolated diff acquisition failure: fallback ${fallback ? "On" : "Off"}`, { skip: process.platform === "win32" }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      await diffRefusal(f.root);
      const adapter = installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "CURRENT-SCRIPT\n"); });
      const warnings: string[] = [];
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: fallback } }, config: config(f.root), onUpdate: update => { if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); } });
      if (!fallback) {
        // #803: a handled, warned, recoverable non-landing stop. No reviewer,
        // no Tools only substitute, no fabricated review cycle or incident.
        assert.equal(result.status, "review_error"); assert.equal(result.acceptedRef, undefined); assert.equal(result.acceptedCommitSha, undefined);
        assert.equal(result.unreviewed, undefined); assert.equal(adapter.turns(), 1); assert.equal(warnings.length, 0);
        assert.deepEqual(result.reviewCycles, []);
        assert.match(result.error!, /^WARNING: Isolated worktree task observed: review not run\. The candidate review patch could not be acquired \(candidate_changed_paths: output_limit_exceeded\) and the snapshot-failure fallback is Off, so no reviewer and no Tools only substitute ran\. The candidate is unreviewed and will not land\./);
        assert.ok(result.summary.startsWith(`${result.error!}\n\n`) || result.summary === result.error, "the warning leads the outcome");
        await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"), "the reviewer is never invoked");
        await assert.rejects(readFile(join(f.artifactDir, "reviews", f.capture.waveId, "cycle-000001.json"), "utf8"), "no review cycle record");
        // Retained verified recovery candidate under the canonical checkpoint.
        const checkpoint = result.checkpoint!;
        assert.ok(checkpoint.verified); assert.match(result.error!, new RegExp(`retained at recovery checkpoint ${checkpoint.ref}\\.`));
        assert.equal(await git(f.capture.repositoryPath, "rev-parse", "--verify", checkpoint.ref), checkpoint.commitSha);
        assert.equal(await git(f.capture.repositoryPath, "show", `${checkpoint.commitSha}:SCRIPT`), "CURRENT-SCRIPT");
        await assert.rejects(git(f.capture.repositoryPath, "rev-parse", "--verify", `refs/pi-review-gate/waves/${f.capture.waveId}/workers/observed`), "no worker landing ref");
        const operation = JSON.parse(await readFile(join(f.artifactDir, "operation.json"), "utf8"));
        assert.equal(operation.state, "paused_recoverable");
        assert.equal(operation.incidents.filter((incident: { cause: string }) => incident.cause === "review_error").length, 0, "not a reviewer incident");
        const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
        assert.equal(durable.status, "review_error"); assert.equal(durable.acceptedRef, undefined); assert.deepEqual(durable.reviewCycles, []);
        assert.equal(durable.evidenceMethod, undefined); assert.match(durable.summary, /^WARNING: Isolated worktree/);
        assert.equal(readFileSync(join(f.source, "SCRIPT"), "utf8"), "before\n", "parent untouched");
      } else {
        assert.equal(result.status, "accepted_with_warnings"); assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
        assert.equal(warnings.length, 1); assert.match(warnings[0]!, /^WARNING: Isolated worktree/);
        assert.match(warnings[0]!, /Candidate review patch acquisition failed \(candidate_changed_paths: output_limit_exceeded\); no exact candidate patch is supplied\./);
        assert.match(result.summary, /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
        const input = (await proof(f.root))[0]!; assert.match(input.prompt, /CURRENT-SCRIPT/); assert.match(input.md, /CURRENT-SCRIPT/); assert.match(input.request, /Tools only \(snapshot-failure fallback\)/);
        assert.match(adapter.feedback[1]!, /Tools only \(snapshot-failure fallback\)/);
        const durable = JSON.parse(await readFile(join(f.artifactDir, "result.json"), "utf8"));
        assert.equal(durable.evidenceMethod, "tool-only-fallback"); assert.match(durable.summary, /WARNING: Isolated worktree/);
      }
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

// #803: fallback On with no structured observations still takes the existing
// Tools only fallback: the reviewer receives no snapshot patch and a truthful
// disclosure that no observations were collected.
test("actual isolated diff acquisition failure: fallback On without structured observations supplies no snapshot patch", { skip: process.platform === "win32" }, async () => {
  const f = await fixture(); const oldPath = process.env.PATH;
  try {
    await diffRefusal(f.root);
    installAdapter(async (request, turn) => { if (turn === 1) await writeFile(join(request.cwd, "SCRIPT"), "UNOBSERVED-SCRIPT\n"); });
    const warnings: string[] = [];
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: true } }, config: config(f.root), onUpdate: update => { if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); } });
    const input = (await proof(f.root))[0]!;
    assert.deepEqual(input.evidence.events, []);
    assert.doesNotMatch(input.patch, /UNOBSERVED-SCRIPT|diff --git/, "no snapshot/exact patch is supplied");
    assert.doesNotMatch(input.prompt, /UNOBSERVED-SCRIPT/);
    assert.match(input.request, /Tools only \(snapshot-failure fallback\)/);
    assert.match(`${input.prompt}\n${input.md}`, /No structured tool observations were collected for this assessment/);
    assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
    assert.equal(result.reviewCycles[0]!.verdict, "pass");
    assert.match(warnings[0]!, /^WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\).*candidate_changed_paths: output_limit_exceeded.*No structured tool observations were collected/);
    assert.equal(result.status, "accepted_with_warnings");
    assert.match(result.summary, /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    // Candidate/alias identity was independently verified around review.
    assert.equal(await git(f.capture.repositoryPath, "rev-parse", "--verify", result.reviewCycles[0]!.candidateRef), result.reviewCycles[0]!.candidateCommit);
  } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

// #803: actual wave settlement. On lands the Tools only fallback-reviewed
// candidate with its warning; Off settles a warned non-landing recoverable stop
// with the verified candidate retained and the parent untouched.
for (const fallback of [false, true]) {
  test(`actual wave settlement after isolated diff acquisition failure: fallback ${fallback ? "On" : "Off"}`, { skip: process.platform === "win32" }, async () => {
    const root = await mkdtemp(join(tmpdir(), "wave-evidence-settle-")); const oldPath = process.env.PATH;
    try {
      const source = join(root, "source"); await mkdir(source);
      await git(source, "init", "-q"); await writeFile(join(source, "SCRIPT"), "before\n");
      await git(source, "add", "."); await git(source, "commit", "-qm", "fixture");
      const head = await git(source, "rev-parse", "HEAD");
      await mkdir(join(root, "artifacts"));
      const marker = await diffRefusal(root);
      // The refusal covers review acquisition only: after the fallback review
      // passed, the confirmation turn lifts it so landing's own planning runs.
      const adapter = installAdapter(async (request, turn) => {
        if (turn === 1) await observedWrite(request, "WAVE-SCRIPT\n");
        if (turn === 2) await rm(marker);
      });
      const result = await executeWave({ cwd: source, tasks: [{ ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: fallback } }],
        config: config(root), artifactDir: join(root, "artifacts"), waveId: `settle-${fallback ? "on" : "off"}` });
      const worker = result.taskResults[0]!;
      assert.equal(await git(source, "rev-parse", "HEAD"), head, "landing never commits in the parent");
      if (!fallback) {
        const manifest = JSON.parse(await readFile(join(result.waveRoot, "wave-manifest.json"), "utf8"));
        assert.equal(manifest.tasks[0].reviewCycle, undefined, "evidence preparation is not a review cycle");
        assert.equal(worker.status, "review_error"); assert.equal(worker.acceptedRef, undefined); assert.equal(worker.acceptedCommitSha, undefined);
        assert.deepEqual(worker.reviewCycles ?? [], []); assert.equal(adapter.turns(), 1);
        assert.match(worker.summary, /^WARNING: Isolated worktree task task-0: review not run\..*snapshot-failure fallback is Off/);
        assert.equal(result.landing?.status === "landed", false);
        assert.deepEqual(result.landing?.appliedPaths ?? [], []);
        assert.equal(readFileSync(join(source, "SCRIPT"), "utf8"), "before\n", "parent untouched");
        assert.equal(await git(source, "status", "--porcelain"), "");
        const checkpoint = worker.checkpoint!;
        assert.ok(checkpoint.verified);
        const repository = (await readWaveCaptureRecord(result.waveRoot)).repositoryPath;
        assert.equal(await git(repository, "rev-parse", "--verify", checkpoint.ref), checkpoint.commitSha, "verified recovery candidate retained");
        assert.equal(await git(repository, "show", `${checkpoint.commitSha}:SCRIPT`), "WAVE-SCRIPT");
        await assert.rejects(git(repository, "rev-parse", "--verify", `refs/pi-review-gate/waves/${result.waveId}/workers/task-0`), "no worker landing ref");
        await assert.rejects(readFile(join(root, "proof.jsonl"), "utf8"), "the reviewer is never invoked");
      } else {
        assert.equal(worker.status, "accepted_with_warnings");
        assert.equal(worker.reviewCycles?.at(-1)?.verdict, "pass");
        assert.match(worker.summary, /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\).*candidate_changed_paths: output_limit_exceeded/);
        assert.equal(result.landing?.status, "landed");
        assert.equal(readFileSync(join(source, "SCRIPT"), "utf8"), "WAVE-SCRIPT\n");
      }
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(root, { recursive: true, force: true }); }
  });
}

// #803: an independent identity gate stays fail closed under both flags. A
// cycle alias moved during the refused acquisition is the ordinary blocking
// identity failure: never the handled Off stop, and never an On fallback
// warning or reviewer invocation.
for (const fallback of [false, true]) {
  test(`fallback ${fallback ? "On" : "Off"} never turns a suspect candidate alias into fallback or the handled review-evidence stop`, { skip: process.platform === "win32" }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      await diffRefusal(f.root, { ref: `refs/pi-review-gate/waves/${f.capture.waveId}/review-candidates/observed/cycle-000001`, to: f.capture.baseCommit });
      installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "SUSPECT-SCRIPT\n"); });
      const warnings: string[] = [];
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: fallback } }, config: config(f.root),
        onUpdate: update => { if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); } });
      assert.equal(result.status, "review_error"); assert.equal(result.acceptedRef, undefined); assert.deepEqual(result.reviewCycles, []);
      if (!fallback) assert.match(result.summary, /^Review cycle identity could not be verified\./);
      assert.match(`${result.summary}\n${result.error}`, /Review cycle alias .* points to /);
      assert.doesNotMatch(`${result.summary}\n${result.error}`, /review not run|WARNING: Isolated worktree|snapshot-failure fallback\)/);
      assert.deepEqual(warnings, [], "no fallback warning");
      await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"), "the reviewer is never invoked");
      assert.equal(readFileSync(join(f.source, "SCRIPT"), "utf8"), "before\n");
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

// #803: steering or cancellation arriving while post-refusal identity checks
// are in flight (the Off stop's settlement checks, or the On pre-fallback
// re-verification) is arbitrated after the review control closes: steering
// reaches the executor, cancellation settles as cancelled.
for (const [fallback, arrival, reason] of [
  [false, "steer", undefined],
  [false, "cancel", new Error("cancel during held identity check")],
  [true, "cancel", new Error("cancel during held identity check")],
  // Any abort reason is valid, including falsy ones; none may be dropped.
  [true, "cancel with null reason", null],
  [true, "cancel with NaN reason", NaN],
] as const) {
  test(`fallback ${fallback ? "On" : "Off"} honours ${arrival} during post-refusal identity checks`, { skip: process.platform === "win32" }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      await diffRefusal(f.root, undefined, true);
      const adapter = installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "HELD-SCRIPT\n"); });
      const abort = new AbortController();
      let reviewControl: import("../src/execution/types").ExecutorLiveControl | undefined;
      const warnings: string[] = [];
      const running = runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: fallback } }, config: config(f.root), signal: abort.signal,
        onUpdate: update => { if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); },
        onLiveControl: control => { if (control?.adapter === "review-gate") reviewControl = control; } });
      const deadline = Date.now() + 20_000;
      while (!(await readFile(join(f.root, "held")).then(() => true, () => false))) {
        assert.ok(Date.now() < deadline, "identity check hold deadline"); await new Promise(done => setTimeout(done, 20));
      }
      if (arrival === "steer") {
        const ack = await reviewControl!.steer!("Also record HELD-STEER in SCRIPT.", "steer-held-1");
        assert.equal(ack.status, "acknowledged");
      } else abort.abort(reason);
      await writeFile(join(f.root, "release"), "yes");
      const result = await running;
      assert.equal(result.acceptedRef, undefined); assert.deepEqual(result.reviewCycles, []);
      assert.equal(readFileSync(join(f.source, "SCRIPT"), "utf8"), "before\n", "parent untouched");
      if (arrival === "steer") {
        assert.equal(adapter.turns(), 2, "acknowledged steering reached the executor");
        assert.match(adapter.feedback[1]!, /\[steer-held-1\] Also record HELD-STEER in SCRIPT\./);
        // The steered candidate re-enters review and, still Off, stops handled.
        assert.equal(result.status, "review_error");
        assert.match(result.error!, /^WARNING: Isolated worktree task observed: review not run\./);
      } else {
        assert.equal(result.status, "cancelled"); assert.equal(adapter.turns(), 1);
        assert.doesNotMatch(`${result.summary}\n${result.error}`, /review not run|snapshot-failure fallback\)/);
        assert.deepEqual(warnings, [], "no fallback warning");
        const operation = JSON.parse(await readFile(join(f.artifactDir, "operation.json"), "utf8"));
        assert.equal(operation.state, "cancelled");
      }
      await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"), "the reviewer is never invoked");
    } finally { await writeFile(join(f.root, "release"), "yes").catch(() => undefined); process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const restoreCapture of [false, true]) {
test(`snapshot-preferring worker ${restoreCapture ? "recovers snapshot" : "warns on each fallback"} for new SCRIPT content`, { skip: process.platform === "win32" }, async () => {
  const f = await fixture(); const oldPath = process.env.PATH;
  try {
    const marker = await diffRefusal(f.root);
    installAdapter(async (request, turn) => {
      if (turn <= 2) await observedWrite(request, `CURRENT-${turn}\n`);
      if (turn === 2 && restoreCapture) await rm(marker);
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: true } }, config: config(f.root) });
    assert.equal(result.status, restoreCapture ? "accepted" : "accepted_with_warnings");
    assert.deepEqual(result.reviewCycles.map(c => c.reviewOutput.evidenceMethod), ["tool-only-fallback", restoreCapture ? "snapshot" : "tool-only-fallback"]);
    assert.equal(result.summary.split("\n").filter(line => /^WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/.test(line)).length, restoreCapture ? 1 : 2);
    if (restoreCapture) assert.match((await proof(f.root))[1]!.patch, /CURRENT-2/);
  } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

}

for (const reviewed of [false, true]) {
  test(`real Start/Add land with Primary tool basis and ${reviewed ? "reviewed" : "unreviewed"} worker bookkeeping`, async () => {
    const f = await fixture(); let controller: BackgroundExecutionController | undefined;
    try {
      const cfg = config(f.root, { subtaskEnabled: reviewed, evidence: { primaryToolOnly: true, worktreeToolOnly: reviewed, inplaceToolOnly: false } });
      const state = createState(); rememberUserRequest(state, "start and add tasks"); beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: f.source, capturedAt: new Date().toISOString() });
      // Do not make a new observed write on every confirmation.
      let requests = 0;
      installAdapter(async request => { if (++requests % (reviewed ? 2 : 1) === 1 || !reviewed) await observedWrite(request, "SCRIPT-controller\n"); });
      const warnings: string[] = [];
      controller = new BackgroundExecutionController({ config: cfg, state, cwd: () => f.source, pi: {}, notify: message => { warnings.push(message); } });
      const started = await controller.start([task]);
      const wait = async (taskId: string) => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          const current = controller!.inspect(started.executionId, taskId).tasks[0]!;
          if (current.state === "landed") return current;
          assert.ok(!["failed", "paused_recoverable"].includes(current.state), JSON.stringify(current));
          assert.ok(Date.now() < deadline, "controller fixture deadline"); await new Promise(done => setTimeout(done, 20));
        }
      };
      const first = await wait(started.tasks[0]!.taskId);
      assert.equal(first.result?.taskResults[0]?.status, reviewed ? "accepted" : "completed_unreviewed");
      // Add must produce a different candidate, not a no-op tree.
      mock.restoreAll(); let addTurn = 0; installAdapter(async request => { if (++addTurn === 1) await observedWrite(request, "SCRIPT-added\n"); });
      const added = await controller.add(started.executionId, [task]); await wait(added.tasks.at(-1)!.taskId);
      assert.equal(state.reviewWindow?.baseline?.kind, "tool");
      assert.ok(warnings.every(w => !w.includes("Legacy Git parent baseline")));
      if (!reviewed) { assert.equal(state.reviewWindow!.evidence.requiresReview, true); assert.match(state.reviewWindow!.evidence.reviewEvidenceNotes!.join(" "), /landing bookkeeping, not observed tool actions/); }
    } finally { await controller?.shutdown(); mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const landing of ["landed", "conflicted"] as const) {
test(`actual fallback is always-on UI and final ${landing} model outcome in Quiet mode with optional notices Off`, { skip: process.platform === "win32" }, async () => {
  const f = await fixture(); const oldPath = process.env.PATH; let controller: BackgroundExecutionController | undefined;
  try {
    const marker = await diffRefusal(f.root);
    const cfg = config(f.root, { evidence: { primaryToolOnly: true, snapshotFailureFallback: true } });
    const state = createState(); rememberUserRequest(state, "run fallback worker"); beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: f.source, capturedAt: new Date().toISOString() });
    installAdapter(async (request, turn) => {
      if (turn === 1) await observedWrite(request, "CURRENT-CONTROLLER\n");
      else {
        await rm(marker, { force: true });
        if (landing === "conflicted") await writeFile(join(f.source, "SCRIPT"), "CONCURRENT-SOURCE\n");
      }
    });
    const ui: string[] = []; const model: Array<{ content?: unknown }> = [];
    controller = new BackgroundExecutionController({ config: cfg, state, cwd: () => f.source,
      pi: { sendMessage: (message: { content?: unknown }) => model.push(message) }, notify: message => { ui.push(message); } });
    const started = await controller.start([task]); const id = started.tasks[0]!.taskId;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const current = controller.inspect(started.executionId, id).tasks[0]!;
      if (current.state === landing) break;
      assert.ok(!["failed", "paused_recoverable"].includes(current.state), JSON.stringify(current));
      assert.ok(Date.now() < deadline, "fallback controller deadline"); await new Promise(done => setTimeout(done, 20));
    }
    const final = controller.inspect(started.executionId, id).tasks[0]!;
    await controller.shutdown();
    assert.equal(ui.filter(w => /^WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/.test(w)).length, 1);
    assert.ok(model.some(message => typeof message.content === "string" && /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/.test(message.content)), "actual completion sent to model carries fallback independent of optional notices");
    assert.match(final.summary ?? "", /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    if (landing === "conflicted") assert.match(await readFile(join(f.source, "SCRIPT"), "utf8"), /CONCURRENT-SOURCE/);
  } finally { await controller?.shutdown(); process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});
}

test("real continuation completion snapshot includes fallback in Quiet model delivery and collapsed success rendering", { skip: process.platform === "win32" }, async () => {
  const f = await fixture(); const oldPath = process.env.PATH; let controller: BackgroundExecutionController | undefined;
  try {
    const cfg = config(f.root, { evidence: { primaryToolOnly: true, snapshotFailureFallback: true } });
    const state = createState(); rememberUserRequest(state, "continue the worker"); beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: f.source, capturedAt: new Date().toISOString() });
    let continuing = false; let continuationTurns = 0; let marker: string | undefined;
    installAdapter(async (request, turn) => {
      if (!continuing) { if (turn === 1) await observedWrite(request, "INITIAL-SCRIPT\n"); }
      else if (++continuationTurns === 1) await observedWrite(request, "CONTINUED-SCRIPT\n");
      else if (marker) await rm(marker, { force: true });
    });
    const ui: string[] = []; const model: Array<{ content?: unknown; details?: unknown }> = [];
    controller = new BackgroundExecutionController({ config: cfg, state, cwd: () => f.source,
      pi: { sendMessage: (message: { content?: unknown; details?: unknown }) => model.push(message) }, notify: message => { ui.push(message); } });
    const started = await controller.start([task]); const id = started.tasks[0]!.taskId;
    const wait = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 30_000;
      while (!predicate()) {
        const current = controller!.inspect(started.executionId, id).tasks[0]!;
        assert.ok(!["failed", "paused_recoverable", "conflicted"].includes(current.state), JSON.stringify(current));
        assert.ok(Date.now() < deadline, label); await new Promise(done => setTimeout(done, 20));
      }
    };
    await wait(() => model.some(message => typeof message.content === "string" && message.content.startsWith(`Task ${id} landed independently`)), "initial completion delivery");
    marker = await diffRefusal(f.root); continuing = true; model.length = 0; ui.length = 0;
    const admissionDeadline = Date.now() + 30_000;
    for (;;) {
      try {
        await controller.continueTask({ executionId: started.executionId, taskId: id, instructions: "CONTINUE_SCRIPT: update SCRIPT again", instructionId: "continue-evidence-warning", actor: "user" });
        break;
      } catch (error) {
        if (!(error instanceof Error) || !/already active/.test(error.message) || Date.now() >= admissionDeadline) throw error;
        await new Promise(done => setTimeout(done, 20));
      }
    }
    await wait(() => model.some(message => typeof message.content === "string" && message.content.startsWith(`Task ${id} continuation landed.`)), "continuation completion delivery");
    const delivered = model.find(message => typeof message.content === "string" && message.content.startsWith(`Task ${id} continuation landed.`))!;
    assert.match(delivered.content as string, /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    assert.equal(ui.filter(message => /^WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/.test(message)).length, 1);
    setPiTuiHost({ wrapTextWithAnsi: (text: string) => text.split("\n") });
    const card = renderSubtaskEventCollapsed(delivered, {}, { bold: (text: string) => text, fg: (_color: string, text: string) => text });
    assert.match(card.render(1000).join("\n"), /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    assert.match(await readFile(join(f.source, "SCRIPT"), "utf8"), /CONTINUED-SCRIPT/);
    assert.match(controller.inspect(started.executionId, id).tasks[0]!.summary ?? "", /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    assert.match((await proof(f.root)).at(-1)!.prompt, /CONTINUED-SCRIPT/);
  } finally { await controller?.shutdown(); process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

for (const negative of ["reviewer", "candidate", "normalized-candidate", "checkpoint", "cancel", "unknown-acquisition", "construction"] as const) {
  test(`fallback On never rescues ${negative} failure in actual worker lifecycle`, { skip: process.platform === "win32" && ["reviewer", "candidate", "normalized-candidate", "checkpoint", "unknown-acquisition"].includes(negative) }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      const cfg = config(f.root);
      const abort = new AbortController();
      if (["reviewer", "candidate", "normalized-candidate"].includes(negative)) await diffRefusal(f.root);
      if (negative === "reviewer") cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_ERROR: "1" };
      if (negative === "construction") {
        // An unusable managed worktree is construction/integrity failure, not
        // evidence acquisition. No branch or ownership metadata is changed.
        await rm(join(f.worktree.worktreeRoot, ".git"));
      }
      if (negative === "unknown-acquisition") {
        const original = (await exec("which", ["git"])).stdout.trim(); const bin = join(f.root, "bin"); await mkdir(bin);
        await writeFile(join(bin, "git"), `#!/bin/sh\nif [ "$1" = diff ] && [ "$2" = --binary ]; then exit 73; fi\nexec '${original}' "$@"\n`); await chmod(join(bin, "git"), 0o755); process.env.PATH = `${bin}:${oldPath}`;
      }
      installAdapter(async (request, turn) => {
        if (turn === 1) await observedWrite(request, "CURRENT-NEGATIVE\n");
        if (negative === "normalized-candidate" && turn === 2) await writeFile(join(request.cwd, "REPORT"), "unobserved addition\n");
        if (negative === "checkpoint") await symlink("../unlandable-outside", join(request.cwd, "escape-link"));
        if (negative === "cancel") abort.abort();
        if (negative === "candidate" && turn === 2) await git(f.capture.repositoryPath, "update-ref", `refs/pi-review-gate/waves/${f.capture.waveId}/review-candidates/observed/cycle-000001`, f.capture.baseCommit);
      });
      let completions = 0;
      let result: Awaited<ReturnType<typeof runWaveWorkerLifecycle>> | undefined;
      let thrown: unknown;
      try {
        result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: true } }, config: cfg, signal: abort.signal,
          onUpdate: update => {
            if (negative === "normalized-candidate" && update.phase === "completing" && ++completions === 2) {
              const operation = JSON.parse(readFileSync(join(f.artifactDir, "operation.json"), "utf8"));
              execFileSync("git", ["update-ref", operation.checkpoint.ref, f.capture.baseCommit], { cwd: f.capture.repositoryPath, env: gitEnv });
            }
          },
        });
      } catch (error) { thrown = error; }
      assert.ok(thrown || result, "must produce a blocking outcome");
      assert.equal(result?.acceptedRef, undefined);
      assert.ok(thrown || ["review_error", "executor_error", "cancelled"].includes(result!.status), result?.status);
      if (["reviewer", "candidate", "normalized-candidate"].includes(negative)) assert.match(result!.summary, /WARNING: Isolated worktree.*Tools only \(snapshot-failure fallback\)/);
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const worktreeToolOnly of [false, true]) {
  test(`actual worktree consumer ignores opposite Primary/InPlace toggles: ${worktreeToolOnly}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root, { evidence: { primaryToolOnly: !worktreeToolOnly, worktreeToolOnly, inplaceToolOnly: !worktreeToolOnly } });
      installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "SCOPED-SCRIPT\n"); });
      const policy = captureWorkerReviewEvidencePolicy(effectiveReviewEvidenceSettings(cfg), "execute");
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: policy }, config: cfg });
      assert.equal(result.status, "accepted"); assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, worktreeToolOnly ? "tool-only" : "snapshot");
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const primaryToolOnly of [false, true]) for (const worktreeToolOnly of [false, true]) for (const inplaceToolOnly of [false, true]) {
  test(`scope isolation ${primaryToolOnly}/${worktreeToolOnly}/${inplaceToolOnly}`, () => {
    const settings = effectiveReviewEvidenceSettings(normalizeConfig({ review: { evidence: { primaryToolOnly, worktreeToolOnly, inplaceToolOnly } } }));
    assert.equal(captureWorkerReviewEvidencePolicy(settings, "execute").toolOnly, worktreeToolOnly);
    assert.equal(captureWorkerReviewEvidencePolicy(settings, "inplace").toolOnly, inplaceToolOnly);
  });
}

/** Make the review-patch diff hang; every spawned pid is recorded for reaping checks. */
async function diffHang(root: string) {
  const original = (await exec("which", ["git"])).stdout.trim();
  const bin = join(root, "bin"); await mkdir(bin);
  const marker = join(root, "hang-evidence"), pids = join(root, "hung-pids"); await writeFile(marker, "yes");
  await writeFile(join(bin, "git"), `#!/bin/sh\nif [ "$1" = diff ] && [ "$2" = --raw ] && [ "$3" = -z ] && [ "$4" = --no-renames ] && [ -f '${marker}' ]; then echo $$ >> '${pids}'; exec '${process.execPath}' -e "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"; fi\nexec '${original}' "$@"\n`);
  await chmod(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return { marker, hung: async () => (await readFile(pids, "utf8")).trim().split("\n").map(Number) };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const worktreePolicy = (fallback: boolean) => ({ scope: "worktree" as const, toolOnly: false, snapshotFailureFallback: fallback });

for (const fallback of [false, true]) {
  test(`#1200 isolated review-patch expiry reaps Git and follows fallback ${fallback ? "On" : "Off"}`, { skip: process.platform === "win32" }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      const { hung } = await diffHang(f.root);
      const adapter = installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "TIMED-SCRIPT\n"); });
      const cfg = config(f.root); cfg.reviewCaptureTimeoutMs = 1_000;
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(fallback) }, config: cfg });
      assert.equal((await hung()).length, 1);
      assert.ok((await hung()).every((pid) => !alive(pid)), "a SIGTERM-resistant diff is reaped, not detached");
      assert.match(result.summary, /candidate_review_patch: capture_timeout; Review checkpoint capture timed out after 1000 ms\)/);
      if (fallback) {
        assert.equal(result.status, "accepted_with_warnings", result.error);
        assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
        assert.doesNotMatch((await proof(f.root))[0]!.patch, /diff --git/);
      } else {
        assert.equal(result.status, "review_error"); assert.equal(adapter.turns(), 1);
        assert.deepEqual(result.reviewCycles, []); assert.equal(result.acceptedRef, undefined);
        assert.ok(result.checkpoint?.verified, "the verified candidate is retained");
        await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
      }
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

/** Expire only the pre-execution snapshot; later acquisitions get a budget a loaded machine cannot exhaust. */
function expireBaseSnapshot(cfg: ReviewGateConfig): () => number {
  let captures = 0;
  cfg.reviewCaptureTimeoutMs = 60;
  mock.method(captureModule, "createWorkspaceSnapshot", (_cwd: string, options: { signal?: AbortSignal }) => {
    captures++;
    return new Promise((_done, reject) => options.signal!.addEventListener("abort", () => { cfg.reviewCaptureTimeoutMs = 60_000; reject(options.signal!.reason); }, { once: true }));
  });
  return () => captures;
}
const missingBase = /worktree review snapshot from before execution is missing \(worktree_review_snapshot: capture_timeout; Review checkpoint capture timed out after 60 ms\)/;

for (const fallback of [false, true]) {
  test(`#1286 an expired base snapshot still supplies the exact patch with fallback ${fallback ? "On" : "Off"}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root), captures = expireBaseSnapshot(cfg);
      const adapter = installAdapter(async (request, turn) => {
        if (turn !== 1) return;
        await observedWrite(request, "EXACT-SCRIPT\n");
        // No tool observation reports this file; only the commit patch shows it.
        await writeFile(join(request.cwd, "UNOBSERVED"), "UNOBSERVED-CONTENT\n");
        await writeFile(join(request.cwd, "IMAGE"), Buffer.from([0, 1, 2, 0, 255]));
      });
      const messages: string[] = [], warnings: string[] = [];
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(fallback) }, config: cfg,
        onUpdate: (update) => { messages.push(update.message); if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); } });
      assert.equal(result.status, "accepted", result.error);
      assert.equal(captures(), 1, "no workspace snapshot is taken over the executor's work");
      assert.equal(adapter.turns(), 2);
      const { reviewOutput } = result.reviewCycles[0]!;
      assert.equal(reviewOutput.evidenceMethod, "snapshot");
      assert.match(reviewOutput.evidenceCoverageNotice!, missingBase);
      const [input] = await proof(f.root);
      assert.match(input!.patch, /\+EXACT-SCRIPT/); assert.match(input!.patch, /\+UNOBSERVED-CONTENT/);
      assert.match(input!.request, missingBase);
      assert.doesNotMatch(input!.request, /Tools only \(snapshot-failure fallback\)\. Snapshot evidence/);
      const metadata = JSON.parse(await readFile(join(reviewOutput.invocationDir!, "metadata.json"), "utf8"));
      assert.equal(metadata.exactSnapshotReviewed, false, "the missing snapshot is never certified");
      assert.deepEqual(metadata.exactChangedPaths, ["IMAGE", "SCRIPT", "UNOBSERVED"]);
      const files = JSON.parse(await readFile(join(reviewOutput.invocationDir!, "changed-files.json"), "utf8")) as Array<{ path: string; status: string; binary: boolean; reviewRole: string }>;
      assert.deepEqual(files.map(({ path, status, binary, reviewRole }) => [path, status, binary, reviewRole]), [
        ["IMAGE", "added", true, "submitted_workspace_change"], ["SCRIPT", "modified", false, "submitted_workspace_change"],
        ["UNOBSERVED", "added", false, "submitted_workspace_change"],
      ], "committed changes are submitted changes, never side effects");
      assert.doesNotMatch(input!.request, /The isolated snapshot contains/);
      assert.match(result.summary, missingBase, "the final task result names the missing snapshot");
      assert.deepEqual(warnings, [], "no fallback ran");
      assert.ok(messages.some((message) => missingBase.test(message)), "progress discloses the missing snapshot");
      assert.match(adapter.feedback[1]!, missingBase, "the worker is told as well");
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });

  test(`#1286 an expired base snapshot and an unavailable patch follow fallback ${fallback ? "On" : "Off"}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root), captures = expireBaseSnapshot(cfg);
      mock.method(waveCommits, "buildCandidateReviewPatch", async () => { throw new waveCommits.CandidateReviewPatchAcquisitionFailure("candidate_changed_paths", "output_limit_exceeded"); });
      const adapter = installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "NO-PATCH-SCRIPT\n"); });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(fallback) }, config: cfg });
      assert.equal(captures(), 1);
      assert.ok(result.checkpoint?.verified);
      if (fallback) {
        assert.equal(result.status, "accepted_with_warnings", result.error);
        assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
        assert.match(result.summary, /Candidate review patch acquisition failed \(candidate_changed_paths: output_limit_exceeded\); no exact candidate patch is supplied/);
        assert.match(result.summary, missingBase);
        assert.doesNotMatch((await proof(f.root))[0]!.patch, /diff --git/);
      } else {
        assert.equal(result.status, "review_error"); assert.equal(adapter.turns(), 1);
        assert.deepEqual(result.reviewCycles, []); assert.equal(result.acceptedRef, undefined);
        assert.match(result.error!, /review not run\. The candidate review patch could not be acquired \(candidate_changed_paths: output_limit_exceeded\) and the snapshot-failure fallback is Off/);
        await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
      }
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("#1286 each later round tries the exact patch again after an expired base snapshot", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root), captures = expireBaseSnapshot(cfg); cfg.maxCorrectionCycles = 3;
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
    const build = waveCommits.buildCandidateReviewPatch; let attempts = 0;
    mock.method(waveCommits, "buildCandidateReviewPatch", async (...args: Parameters<typeof build>) => {
      if (++attempts === 1) throw new waveCommits.CandidateReviewPatchAcquisitionFailure("candidate_review_patch", "capture_timeout");
      return build(...args);
    });
    installAdapter(async (request, turn) => {
      if (turn <= 3) await observedWrite(request, `ROUND-${turn}\n`);
      // Unobserved work after the pass changes the tree and must be reviewed.
      if (turn === 4) await writeFile(join(request.cwd, "LATE"), "LATE-CONTENT\n");
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    assert.deepEqual(result.reviewCycles.map((cycle) => cycle.reviewOutput.evidenceMethod), ["tool-only-fallback", "snapshot", "snapshot", "snapshot"]);
    assert.equal(attempts, 4); assert.equal(captures(), 1);
    const inputs = await proof(f.root);
    assert.doesNotMatch(inputs[0]!.patch, /diff --git/);
    assert.match(inputs[1]!.patch, /\+ROUND-2/); assert.match(inputs[2]!.patch, /\+ROUND-3/);
    assert.match(inputs[3]!.patch, /\+LATE-CONTENT/);
    for (const response of ["0001", "0002"]) {
      const exchange = await readFile(join(result.reviewCycles[1]!.reviewOutput.bundleDir!, "exchanges", response, "submitted.patch"), "utf8");
      assert.match(exchange, /own workspace delta was not measured/);
    }
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1286 a patch round followed by a fallback round keeps each notice tied to its assessment", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root); expireBaseSnapshot(cfg); cfg.maxCorrectionCycles = 3;
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
    const build = waveCommits.buildCandidateReviewPatch; let attempts = 0;
    mock.method(waveCommits, "buildCandidateReviewPatch", async (...args: Parameters<typeof build>) => {
      if (++attempts === 2) throw new waveCommits.CandidateReviewPatchAcquisitionFailure("candidate_review_patch", "capture_timeout");
      return build(...args);
    });
    installAdapter(async (request, turn) => { if (turn <= 3) await observedWrite(request, `TIED-${turn}\n`); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    assert.deepEqual(result.reviewCycles.map((cycle) => cycle.reviewOutput.evidenceMethod), ["snapshot", "tool-only-fallback", "snapshot"]);
    const second = (await proof(f.root))[1]!;
    assert.doesNotMatch(second.patch, /diff --git/);
    assert.match(second.md, /assessment 1 at [^ ]+: The worktree review snapshot from before execution is missing [^\n]*The exact patch [^\n]* is supplied/);
    assert.match(second.md, /assessment 2 at [^ ]+: [^\n]*no exact candidate patch is supplied/);
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1286 a truncated patch with a deleted file is disclosed after an expired base snapshot", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root); expireBaseSnapshot(cfg); cfg.maxPatchBytes = 200;
    installAdapter(async (request, turn) => {
      if (turn !== 1) return;
      await rm(join(request.cwd, "SCRIPT"));
      await writeFile(join(request.cwd, "LONG"), "long line\n".repeat(200));
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    const { reviewOutput } = result.reviewCycles[0]!;
    assert.match(reviewOutput.evidenceCoverageNotice!, /is supplied, truncated at the configured size limit\./);
    const [input] = await proof(f.root);
    assert.ok(Buffer.byteLength(input!.patch) <= 200);
    const files = JSON.parse(await readFile(join(reviewOutput.invocationDir!, "changed-files.json"), "utf8")) as Array<{ path: string; status: string }>;
    assert.deepEqual(files.map(({ path, status }) => [path, status]), [["LONG", "added"], ["SCRIPT", "deleted"]], "every changed path is listed although the patch is cut");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1286 a moved review alias blocks before the exact patch is built", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root); expireBaseSnapshot(cfg);
    const pin = waveCommits.pinReviewCycleCandidate, build = mock.method(waveCommits, "buildCandidateReviewPatch");
    mock.method(waveCommits, "pinReviewCycleCandidate", async (...args: Parameters<typeof pin>) => {
      const pinned = await pin(...args);
      await git(f.capture.repositoryPath, "update-ref", waveCommits.reviewCycleAliasRefName(f.capture.waveId, "observed", 1), f.capture.baseCommit);
      return pinned;
    });
    installAdapter(async (request) => { await observedWrite(request, "MOVED-ALIAS\n"); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "review_error"); assert.equal(result.acceptedRef, undefined);
    assert.equal(build.mock.callCount(), 0);
    await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

/** Expire the chosen workspace snapshots: 1 precedes execution, later ones settle a review. Everything else gets a budget a loaded machine cannot exhaust. */
function expireSettlement(cfg: ReviewGateConfig, expired: number[], beforeExpiry?: () => Promise<unknown>): () => number {
  const snapshot = captureModule.createWorkspaceSnapshot, acquire = reviewEvidence.acquireReviewWorkspaceSnapshot; let captures = 0;
  cfg.reviewCaptureTimeoutMs = 60_000;
  mock.method(reviewEvidence, "acquireReviewWorkspaceSnapshot", async (...[cwd, config, ...rest]: Parameters<typeof acquire>) => {
    if (!expired.includes(captures + 1)) return acquire(cwd, config, ...rest);
    await beforeExpiry?.();
    return acquire(cwd, { ...config, reviewCaptureTimeoutMs: 60 }, ...rest);
  });
  mock.method(captureModule, "createWorkspaceSnapshot", (cwd: string, options: Parameters<typeof snapshot>[1]) => !expired.includes(++captures) ? snapshot(cwd, options)
    : new Promise((_done, reject) => options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true })));
  return () => captures;
}
const missingSettlement = /worktree review snapshot from after execution is missing \(settlement_capture: capture_timeout; Review checkpoint capture timed out after 60 ms\)/;

for (const fallback of [false, true]) {
  test(`#1286 an expired settlement snapshot still supplies the exact patch with fallback ${fallback ? "On" : "Off"}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root), captures = expireSettlement(cfg, [2]);
      const adapter = installAdapter(async (request, turn) => {
        if (turn !== 1) return;
        await observedWrite(request, "SETTLE-SCRIPT\n");
        // No tool observation reports this file; only the commit patch shows it.
        await writeFile(join(request.cwd, "UNOBSERVED"), "UNOBSERVED-CONTENT\n");
      });
      const messages: string[] = [], warnings: string[] = [];
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(fallback) }, config: cfg,
        onUpdate: (update) => { messages.push(update.message); if (update.reviewEvidenceWarning) warnings.push(update.reviewEvidenceWarning.message); } });
      assert.equal(result.status, "accepted", result.error);
      assert.equal(captures(), 2);
      const { reviewOutput } = result.reviewCycles[0]!;
      assert.equal(reviewOutput.evidenceMethod, "snapshot");
      assert.match(reviewOutput.evidenceCoverageNotice!, missingSettlement);
      const [input] = await proof(f.root);
      assert.match(input!.patch, /\+SETTLE-SCRIPT/); assert.match(input!.patch, /\+UNOBSERVED-CONTENT/);
      assert.match(input!.request, missingSettlement);
      assert.match(input!.request, /No workspace snapshot from after execution exists/);
      assert.doesNotMatch(input!.request, /The isolated snapshot contains/);
      const metadata = JSON.parse(await readFile(join(reviewOutput.invocationDir!, "metadata.json"), "utf8"));
      assert.equal(metadata.exactSnapshotReviewed, false, "the missing snapshot is never certified");
      const files = JSON.parse(await readFile(join(reviewOutput.invocationDir!, "changed-files.json"), "utf8")) as Array<{ path: string; status: string; reviewRole: string }>;
      assert.deepEqual(files.map(({ path, status, reviewRole }) => [path, status, reviewRole]), [
        ["SCRIPT", "modified", "submitted_workspace_change"], ["UNOBSERVED", "added", "submitted_workspace_change"],
      ]);
      assert.deepEqual(warnings, [], "no fallback ran");
      assert.ok(messages.some((message) => missingSettlement.test(message)), "progress discloses the missing snapshot");
      assert.match(result.summary, missingSettlement, "the final task result names the missing snapshot");
      assert.match(adapter.feedback[1]!, missingSettlement, "the worker is told as well");
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });

  test(`#1286 a settlement snapshot that fails without expiring follows fallback ${fallback ? "On" : "Off"}`, async () => {
    const f = await fixture();
    try {
      const snapshot = captureModule.createWorkspaceSnapshot; let captures = 0;
      mock.method(captureModule, "createWorkspaceSnapshot", async (cwd: string, options: Parameters<typeof snapshot>[1]) => {
        if (++captures === 2) throw new Error("unreadable entry");
        return snapshot(cwd, options);
      });
      installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "FAILED-SCRIPT\n"); });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(fallback) }, config: config(f.root) });
      assert.equal(result.status, fallback ? "accepted_with_warnings" : "review_error", result.error);
      assert.match(result.summary, /settlement_capture: snapshot_acquisition_failed/);
      if (fallback) assert.equal(result.reviewCycles[0]!.reviewOutput.evidenceMethod, "tool-only-fallback");
      else {
        assert.equal(result.acceptedRef, undefined);
        await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
      }
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("#1286 each round after an expired settlement snapshot captures again", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root), captures = expireSettlement(cfg, [2, 3, 5]); cfg.maxCorrectionCycles = 3;
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
    installAdapter(async (request, turn) => { if (turn <= 3) await observedWrite(request, `SETTLE-${turn}\n`);
      // Unobserved work after the pass changes the tree and must be reviewed.
      if (turn === 4) await writeFile(join(request.cwd, "LATE"), "LATE-CONTENT\n");
    });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(false) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    assert.equal(captures(), 5);
    const outputs = result.reviewCycles.map((cycle) => cycle.reviewOutput);
    assert.deepEqual(outputs.map((output) => output.evidenceMethod), ["snapshot", "snapshot", "snapshot", "snapshot"]);
    assert.deepEqual(outputs.map((output) => missingSettlement.test(output.evidenceCoverageNotice ?? "")), [true, true, false, true]);
    const certified = await Promise.all(outputs.map(async (output) => JSON.parse(await readFile(join(output.invocationDir!, "metadata.json"), "utf8")).exactSnapshotReviewed));
    assert.deepEqual(certified, [false, false, true, false], "only the round with both snapshots is certified");
    const inputs = await proof(f.root);
    inputs.slice(0, 3).forEach((input, index) => assert.match(input.patch, new RegExp(`\\+SETTLE-${index + 1}`)));
    assert.match(inputs[3]!.patch, /\+LATE-CONTENT/);
    // The first review has no response of its own, so response N precedes review N + 1.
    const responses = await Promise.all(["0001", "0002", "0003"].map((response) => readFile(join(outputs[3]!.bundleDir!, "exchanges", response, "submitted.patch"), "utf8")));
    assert.deepEqual(responses.map((patch) => /own workspace delta was not measured/.test(patch)), [true, true, true],
      "a response is never credited with earlier work");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1286 a response is measured again once the round before it had both snapshots", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root), binaries = mock.method(waveCommits, "listCandidateBinaryPaths"); expireSettlement(cfg, [2]); cfg.maxCorrectionCycles = 3;
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
    installAdapter(async (request, turn) => { if (turn <= 3) await observedWrite(request, `MEASURED-${turn}\n`); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    assert.equal(binaries.mock.callCount(), 1, "rounds with both snapshots run no extra content comparison");
    const responses = await Promise.all(["0001", "0002"].map((response) => readFile(join(result.reviewCycles[2]!.reviewOutput.bundleDir!, "exchanges", response, "submitted.patch"), "utf8")));
    assert.match(responses[0]!, /own workspace delta was not measured/);
    assert.match(responses[1]!, /-MEASURED-2\n\+MEASURED-3/);
    assert.match(await readFile(join(result.reviewCycles[2]!.reviewOutput.bundleDir!, "exchanges", "0001", "side-effects.patch"), "utf8"), /no captured side-effect changes/,
      "committed work is not relabelled as a side effect");
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1286 a failed binary listing is disclosed and never costs the exact patch", async () => {
  const f = await fixture();
  try {
    const list = waveCommits.listCandidateBinaryPaths;
    const missing = "0".repeat(40), base = f.capture.baseCommit;
    assert.deepEqual(await list(f.capture.repositoryPath, base, base), new Set());
    assert.equal(await list(f.capture.repositoryPath, base, missing), undefined, "a Git failure is no answer, not an error");
    const reason = new Error("stopped");
    await assert.rejects(list(f.capture.repositoryPath, base, base, { signal: AbortSignal.abort(reason) }), (error) => error === reason);
    const cfg = config(f.root); expireSettlement(cfg, [2]);
    mock.method(waveCommits, "listCandidateBinaryPaths", async () => undefined);
    installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "UNLABELLED\n"); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(false) }, config: cfg });
    assert.equal(result.status, "accepted", result.error);
    assert.match(result.reviewCycles[0]!.reviewOutput.evidenceCoverageNotice!, /Git could not identify binary files, so none are marked as binary/);
    assert.match((await proof(f.root))[0]!.patch, /\+UNLABELLED/);
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

for (const failure of ["the patch is unavailable", "the settlement snapshot fails"] as const) {
  test(`#1348 a correction after a Tools only fallback is not credited with earlier work when ${failure}`, async () => {
    const f = await fixture();
    try {
      const cfg = config(f.root); cfg.maxCorrectionCycles = 3;
      cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_NEEDS_CHANGES: "1" };
      if (failure === "the patch is unavailable") {
        const build = waveCommits.buildCandidateReviewPatch; let attempts = 0;
        mock.method(waveCommits, "buildCandidateReviewPatch", async (...args: Parameters<typeof build>) => {
          if (++attempts === 1) throw new waveCommits.CandidateReviewPatchAcquisitionFailure("candidate_review_patch", "capture_timeout");
          return build(...args);
        });
      } else {
        const snapshot = captureModule.createWorkspaceSnapshot; let captures = 0;
        mock.method(captureModule, "createWorkspaceSnapshot", async (cwd: string, options: Parameters<typeof snapshot>[1]) => {
          if (++captures === 2) throw new Error("unreadable entry");
          return snapshot(cwd, options);
        });
      }
      installAdapter(async (request, turn) => { if (turn <= 3) await observedWrite(request, `CREDIT-${turn}\n`); });
      const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
      const outputs = result.reviewCycles.map((cycle) => cycle.reviewOutput);
      assert.deepEqual(outputs.map((output) => output.evidenceMethod), ["tool-only-fallback", "snapshot", "snapshot"], result.error);
      const record = (response: string, file: string) => readFile(join(outputs[2]!.bundleDir!, "exchanges", response, file), "utf8");
      assert.match(await record("0001", "submitted.patch"), /own workspace delta was not measured/);
      assert.match(await record("0001", "side-effects.patch"), /no captured side-effect changes/, "committed work is not relabelled as a side effect");
      assert.match(await record("0002", "submitted.patch"), /-CREDIT-2\n\+CREDIT-3/, "the next response is measured again");
      const inputs = await proof(f.root);
      assert.match(inputs[1]!.patch, /\+CREDIT-2/); assert.match(inputs[2]!.patch, /\+CREDIT-3/);
      const metadata = JSON.parse(await readFile(join(outputs[1]!.invocationDir!, "metadata.json"), "utf8"));
      assert.equal(metadata.exactSnapshotReviewed, true, "the full comparison of that round is still certified");
    } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const interruption of ["timeout", "cancellation"] as const) {
  test(`#1348 a binary listing ${interruption} with a stuck Git child reports cleanup_unconfirmed`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-stuck-listing-")), oldPath = process.env.PATH;
    let child: number | undefined;
    try {
      // Node stands in for Git, so this also hangs on Windows: `git diff …` runs the script named diff.
      const bin = join(root, "bin"), pid = join(root, "pid"); await mkdir(bin);
      if (process.platform === "win32") await copyFile(process.execPath, join(bin, "git.exe"));
      else await symlink(process.execPath, join(bin, "git"));
      await writeFile(join(root, "diff"), `require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000);`);
      process.env.PATH = `${bin}${delimiter}${oldPath}`;
      const bounds = stickDiff("--numstat"), abort = new AbortController();
      const outcome = waveCommits.listCandidateBinaryPaths(root, "a", "b", { signal: abort.signal, timeoutMs: interruption === "timeout" ? 3_000 : 60_000 })
        .then((value) => ({ value }), (error: Error) => ({ error }));
      const deadline = Date.now() + 20_000;
      while (!(child = Number(await readFile(pid, "utf8").catch(() => "")) || undefined)) { assert.ok(Date.now() < deadline, "Git started"); await new Promise((done) => setTimeout(done, 20)); }
      if (interruption === "cancellation") abort.abort(new Error("user cancelled"));
      const settled = await outcome;
      assert.ok("error" in settled, "a Git process that may still run is not a missing label");
      assert.match(settled.error.message, /^cleanup_unconfirmed: /);
      assert.deepEqual(bounds, [60_000]);
      assert.ok(alive(child));
    } finally {
      process.env.PATH = oldPath; mock.restoreAll();
      if (child !== undefined) {
        try { process.kill(child, "SIGKILL"); } catch { /* already gone */ }
        for (let tries = 0; alive(child) && tries < 200; tries++) await new Promise((done) => setTimeout(done, 25));
      }
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
}

test("#1286 a review alias moved during an expired settlement snapshot blocks the review", async () => {
  const f = await fixture();
  try {
    const cfg = config(f.root);
    expireSettlement(cfg, [2, 3, 4, 5, 6], () => git(f.capture.repositoryPath, "update-ref", waveCommits.reviewCycleAliasRefName(f.capture.waveId, "observed", 1), f.capture.baseCommit));
    installAdapter(async (request) => { await observedWrite(request, "MOVED-LATE\n"); });
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "review_error"); assert.equal(result.acceptedRef, undefined);
    await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
  } finally { mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1200 each worker review retry reacquires its patch under a fresh budget", { skip: process.platform === "win32" }, async () => {
  const f = await fixture(); const oldPath = process.env.PATH;
  try {
    const { hung } = await diffHang(f.root);
    installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "RETRY-SCRIPT\n"); });
    const cfg = config(f.root); cfg.reviewCaptureTimeoutMs = 1_000;
    cfg.execution!.retryPolicy = { maxRetries: 1, maxSameIncidentRepeats: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: false };
    cfg.externalAgents!.reviewer!.review!.env = { PROOF: join(f.root, "proof.jsonl"), REVIEW_ERROR: "1" };
    const result = await runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg });
    assert.equal(result.status, "review_error"); assert.equal(result.acceptedRef, undefined);
    assert.equal((await hung()).length, 2, "one acquisition per review attempt");
    assert.ok((await hung()).every((pid) => !alive(pid)));
  } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

test("#1200 cancellation during a hanging review patch settles cancelled, never as an expired budget", { skip: process.platform === "win32" }, async () => {
  for (const reason of [new Error("user cancelled"), null]) {
    const f = await fixture(); const oldPath = process.env.PATH;
    try {
      const { hung } = await diffHang(f.root);
      installAdapter(async (request) => { await observedWrite(request, "CANCEL-SCRIPT\n"); });
      const abort = new AbortController(), cfg = config(f.root); cfg.reviewCaptureTimeoutMs = 60_000;
      const running = runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg, signal: abort.signal });
      const deadline = Date.now() + 20_000;
      while (!(await hung().then(() => true, () => false))) { assert.ok(Date.now() < deadline); await new Promise((done) => setTimeout(done, 20)); }
      abort.abort(reason);
      const result = await running;
      assert.equal(result.status, "cancelled", result.error); assert.deepEqual(result.reviewCycles, []);
      assert.ok((await hung()).every((pid) => !alive(pid)));
    } finally { process.env.PATH = oldPath; mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
  }
});

/** Accept kills of the hung diff without effect, and shorten only the settlement bound. */
function stickDiff(word = "--raw"): number[] {
  const kill = ChildProcess.prototype.kill, timeout = globalThis.setTimeout, bounds: number[] = [];
  mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals) {
    return this.spawnargs.includes(word) ? true : kill.call(this, signal);
  });
  mock.method(globalThis, "setTimeout", ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 30_000 || !run.toString().includes("killedChildUnconfirmed")) return timeout(run, ms, ...args);
    bounds.push(ms ?? 0);
    return timeout(run, 30, ...args);
  }) as typeof setTimeout);
  return bounds;
}

for (const interruption of ["timeout", "cancellation", "steering"] as const) {
  test(`#1202 a review patch ${interruption} with a stuck Git child reports cleanup_unconfirmed without fallback or retry`, { skip: process.platform === "win32" }, async () => {
    const f = await fixture(); const oldPath = process.env.PATH;
    let stuck: () => Promise<number[]> = async () => [];
    try {
      const { marker, hung } = await diffHang(f.root);
      stuck = () => hung().catch(() => []);
      const bounds = stickDiff();
      const adapter = installAdapter(async (request, turn) => {
        // A steered worker gets a fresh review whose own diff is healthy.
        if (turn > 1) await rm(marker, { force: true });
        if (turn <= 2) await observedWrite(request, `STUCK-SCRIPT-${turn}\n`);
      });
      const abort = new AbortController(), cfg = config(f.root);
      cfg.reviewCaptureTimeoutMs = interruption === "timeout" ? 1_000 : 60_000;
      cfg.execution!.retryPolicy = { maxRetries: 2, maxSameIncidentRepeats: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: false };
      const messages: string[] = [], fallbacks: string[] = [];
      let steer: ((instruction: string, id: string) => Promise<unknown>) | undefined;
      const running = runWaveWorkerLifecycle({ ...f, sourceRoot: f.source, taskId: "observed", task: { ...task, reviewEvidencePolicy: worktreePolicy(true) }, config: cfg, signal: abort.signal,
        onLiveControl: (control) => { steer = control?.adapter === "review-gate" ? control.steer : undefined; },
        onUpdate: (update) => { messages.push(update.message); if (update.reviewEvidenceWarning) fallbacks.push(update.reviewEvidenceWarning.message); } });
      if (interruption !== "timeout") {
        const deadline = Date.now() + 20_000;
        while (!(await hung().then(() => true, () => false))) { assert.ok(Date.now() < deadline); await new Promise((done) => setTimeout(done, 20)); }
        if (interruption === "cancellation") abort.abort(new Error("user cancelled"));
        else await steer!("Also keep the header.", "steer-1");
      }
      const result = await running;
      assert.equal((await hung()).length, 1, "no further Git diff is started beside the stuck one");
      assert.deepEqual(bounds, [60_000]);
      assert.deepEqual(fallbacks, []);
      if (interruption === "steering") {
        // The user's newer instruction still wins, with the uncertainty disclosed.
        assert.ok(messages.some((message) => message.startsWith("WARNING: cleanup_unconfirmed: ")), messages.join("\n"));
        assert.match(adapter.feedback[1]!, /Also keep the header\./);
        assert.match((await proof(f.root))[0]!.patch, /STUCK-SCRIPT-2/, "only a fresh, exact review can pass");
      } else {
        assert.equal(result.status, "review_error");
        assert.match(result.error!, /^cleanup_unconfirmed: /);
        assert.deepEqual(result.reviewCycles, []); assert.equal(result.acceptedRef, undefined);
        await assert.rejects(readFile(join(f.root, "proof.jsonl"), "utf8"));
      }
    } finally {
      process.env.PATH = oldPath; mock.restoreAll();
      for (const pid of await stuck()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("#1200 an already-expired review budget leaves wave base, worktree creation, execution and landing untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "wave-evidence-budget-"));
  try {
    const source = join(root, "source"); await mkdir(source);
    await git(source, "init", "-q"); await writeFile(join(source, "SCRIPT"), "before\n");
    await git(source, "add", "."); await git(source, "commit", "-qm", "fixture"); await mkdir(join(root, "artifacts"));
    installAdapter(async (request, turn) => { if (turn === 1) await observedWrite(request, "BUDGET-SCRIPT\n"); });
    const cfg = config(root); cfg.reviewCaptureTimeoutMs = 0;
    const result = await executeWave({ cwd: source, tasks: [{ ...task, reviewEvidencePolicy: worktreePolicy(true) }], config: cfg, artifactDir: join(root, "artifacts"), waveId: "budget-zero" });
    assert.equal(result.taskResults[0]!.status, "accepted_with_warnings", result.taskResults[0]!.error);
    assert.equal(result.landing?.status, "landed");
    // The landing uses Git checkout semantics, including native CRLF conversion.
    assert.match(readFileSync(join(source, "SCRIPT"), "utf8"), /^BUDGET-SCRIPT\r?\n$/);
  } finally { mock.restoreAll(); await rm(root, { recursive: true, force: true }); }
});
