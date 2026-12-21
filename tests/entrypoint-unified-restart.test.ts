// User-runnable real-hook restart smoke:
// npm run build:test && node --test dist-test/tests/entrypoint-unified-restart.test.js
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { activate } from "../src/index";
import { SESSION_STATE_QUARANTINE_MARKER, SessionStateStore } from "../src/session-state";
import { agentCatalog } from "./helpers";
import {
  countingPassReviewerWithPromptDump, createSessionRuntime, indexTestConfig,
  stableJsonForTest, trigger, triggerAgentEnd,
  testAgentDir,
} from "./entrypoint-harness";
import { rawReviewCheckpointRecordPath } from "../src/review-checkpoint";
import * as checkpoints from "../src/review-checkpoint";

const exec = promisify(execFile);
const sessionId = "restart-smoke";
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Restart Smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid",
  GIT_COMMITTER_NAME: "Restart Smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, env: { ...gitEnv, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES } })).stdout;
}

const FINDING = "ORIGINAL_UNRESOLVED_FINDING";
/** The pass reviewer's prompt dump and call count, with a blocking verdict. */
function needsChangesReviewer(callsPath: string, promptPath: string) {
  const reviewer = countingPassReviewerWithPromptDump("fake", callsPath, promptPath);
  const [flag, script] = reviewer.review.args as [string, string];
  const blocking = script.replace(/JSON\.stringify\(\{verdict:'pass'.*?findings:\[\]\}\)/, `JSON.stringify(${JSON.stringify({
    verdict: "needs_changes", summary: "fix required",
    findings: [{ severity: "blocking", file: "work.txt", line: null, issue: FINDING, recommendation: "correct it" }],
  })})`);
  assert.notEqual(blocking, script);
  return { ...reviewer, review: { ...reviewer.review, args: [flag, blocking] } };
}

// Everything created by this fixture stays in the compiled test's ignored
// directory. A fresh activate() and new hook map model process restart without
// replacing the persistent Pi session identity or reusing in-memory state.
async function fixture(gitRoot: boolean, nestedCwd = false, options: {
  evidence?: { snapshotFailureFallback: boolean; primaryToolOnly?: boolean };
  needsChanges?: boolean; maxCorrectionCycles?: number;
} = {}) {
  const root = await mkdtemp(join(__dirname, "unified-restart-smoke-"));
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
  const repoRoot = join(root, "workspace");
  const cwd = nestedCwd ? join(repoRoot, "nested") : repoRoot;
  const sessionDir = join(root, "session");
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir);
  const sessionFile = join(sessionDir, "conversation.jsonl");
  await writeFile(sessionFile, "");
  const callsPath = join(sessionDir, "calls.txt");
  const promptPath = join(sessionDir, "prompt.txt");
  const reviewerCwdPath = join(sessionDir, "reviewer-cwd.txt");
  const configPath = join(sessionDir, "config.json");
  await writeFile(configPath, JSON.stringify({
    ...indexTestConfig,
    retainBundles: "always",
    ...(options.maxCorrectionCycles === undefined ? {} : { maxCorrectionCycles: options.maxCorrectionCycles }),
    externalAgents: agentCatalog(options.needsChanges ? needsChangesReviewer(callsPath, promptPath)
      : countingPassReviewerWithPromptDump("fake", callsPath, promptPath, nestedCwd ? reviewerCwdPath : undefined)),
    review: {
      primaryReviewers: [{ source: "external", id: "fake" }],
      subtaskReviewers: [{ source: "external", id: "fake" }],
      primaryEnabled: true,
      ...(options.evidence ? { evidence: options.evidence } : {}),
    },
  }));
  process.env.PI_REVIEW_GATE_CONFIG = configPath;
  delete process.env.PI_REVIEW_GATE_DISABLED;
  if (gitRoot) {
    await git(repoRoot, "init", "-q");
    await git(repoRoot, "config", "core.autocrlf", "false");
  }
  await writeFile(join(repoRoot, "keep.txt"), "untouched clean tracked\n");
  await writeFile(join(cwd, "work.txt"), "original\n");
  const workPath = nestedCwd ? "nested/work.txt" : "work.txt";
  const trackedBaselinePaths = ["keep.txt", workPath];
  if (nestedCwd) {
    await writeFile(join(repoRoot, ".gitignore"), "ignored-parent.txt\n");
    await writeFile(join(repoRoot, "sibling.txt"), "committed sibling baseline\n");
    trackedBaselinePaths.push(".gitignore", "sibling.txt");
  }
  if (gitRoot) {
    await git(repoRoot, "add", ...trackedBaselinePaths);
    await git(repoRoot, "commit", "-q", "-m", "seed");
    await writeFile(join(cwd, "work.txt"), "staged baseline\n");
    await git(repoRoot, "add", workPath);
    await writeFile(join(cwd, "work.txt"), "staged baseline\nunstaged baseline\n");
  }
  await writeFile(join(cwd, "loose.bin"), Buffer.from([0, 255, 3, 8]));
  const store = new SessionStateStore({ sessionId, sessionFile, cwd });
  return { root, repoRoot, cwd, sessionFile, callsPath, promptPath, reviewerCwdPath, store, async cleanup() {
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    await rm(root, { recursive: true, force: true });
  } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function activateSession(
  f: Fixture, reason: "startup" | "reload" = "startup",
  commands?: Map<string, (args: string, ctx: unknown) => Promise<void>>,
) {
  const rt = createSessionRuntime(sessionId, f.sessionFile, f.cwd);
  if (commands) rt.pi.registerCommand = (name, options) => { commands.set(name, options.handler); };
  await activate(rt.pi);
  await trigger(rt.hooks, "session_start", { type: "session_start", reason }, rt.ctx);
  return rt;
}
async function arm(f: Fixture) {
  const rt = await activateSession(f);
  await trigger(rt.hooks, "input", { cwd: f.cwd, source: "user", text: "edit work and binary only" }, rt.ctx);
  await trigger(rt.hooks, "before_agent_start", { cwd: f.cwd }, rt.ctx);
  const window = (await f.store.restore(f.cwd))?.state.reviewWindow;
  assert.equal(window?.baseline?.kind, "checkpoint", "actual preprompt armed a durable unified baseline");
  assert.equal(window?.activeExchange?.baseline?.kind, "checkpoint");
  if (window?.baseline?.kind !== "checkpoint") throw new Error("missing checkpoint");
  return { rt, baseline: window.baseline.descriptor };
}
async function settle(f: Fixture, rt: Awaited<ReturnType<typeof activateSession>>, marker: string) {
  await writeFile(join(f.cwd, "work.txt"), `${(await readFile(join(f.cwd, "work.txt"), "utf8"))}${marker}\n`);
  await writeFile(join(f.cwd, "loose.bin"), Buffer.from([0, 254, 3, 8]));
  await trigger(rt.hooks, "tool_call", { cwd: f.cwd, toolName: "bash", input: { command: "fixture-update edit" } }, rt.ctx);
  await triggerAgentEnd(rt.hooks, {
    cwd: f.cwd, messages: [{ role: "assistant", content: "edited work and binary" }],
  }, rt.ctx);
  assert.equal(await readFile(f.callsPath, "utf8").catch(() => "missing"), "1", `reviewer calls; notices: ${rt.notices.join(" | ")}`);
  assert.match(rt.notices.join("\n"), /review gate: passed/);
  const window = (await f.store.restore(f.cwd))?.state.reviewWindow;
  assert.equal(window?.reviewHistory.at(-1)?.verdict, "pass");
  assert.deepEqual(window.exchanges.at(-1)?.workspaceChanges.map((c) => [c.path, c.status]).sort(), [
    ["loose.bin", "modified"], ["work.txt", "modified"],
  ]);
  assert.equal(window.exchanges.at(-1)?.workspaceChanges.find((c) => c.path === "loose.bin")?.binary, true);
  const prompt = await readFile(f.promptPath, "utf8");
  assert.match(prompt, new RegExp(marker));
  assert.match(prompt, /loose\.bin/);
  assert.doesNotMatch(prompt, /untouched clean tracked/);
  return window;
}

type Runtime = Awaited<ReturnType<typeof activateSession>>;
type CheckpointDescriptor = Awaited<ReturnType<typeof arm>>["baseline"];

const calls = (f: Fixture): Promise<string> => readFile(f.callsPath, "utf8").catch(() => "missing");
const quarantined = async (f: Fixture): Promise<string[]> =>
  (await readdir(join(f.root, "session"))).filter((name) => name.includes(SESSION_STATE_QUARANTINE_MARKER));
/** Read saved state as a restarted Pi session does. */
const retained = (f: Fixture) => f.store.restore(f.cwd, undefined, { retainPrimaryReview: true });

/** One write observed by the real tool hooks. */
async function observedWrite(f: Fixture, rt: Runtime, toolCallId: string, content: string): Promise<void> {
  const input = { path: "work.txt", content };
  await trigger(rt.hooks, "tool_call", { cwd: f.cwd, toolName: "write", toolCallId, input }, rt.ctx);
  await writeFile(join(f.cwd, "work.txt"), content);
  await trigger(rt.hooks, "tool_result", { cwd: f.cwd, toolName: "write", toolCallId, input,
    result: { content: [{ type: "text", text: "written" }] } }, rt.ctx);
}
const turnEnd = (f: Fixture) => ({ cwd: f.cwd, messages: [{ role: "assistant", content: "edited work" }] });

/** Damage one checkpoint's owned evidence; returns the record that must never be released or rewritten. */
async function damageCheckpoint(f: Fixture, baseline: CheckpointDescriptor, damage: "corrupt" | "missing"): Promise<string | undefined> {
  if (baseline.kind === "raw") {
    const record = rawReviewCheckpointRecordPath({ agentDir: testAgentDir, sessionId }, await realpath(f.cwd), baseline);
    if (damage === "missing") await rm(record);
    else await writeFile(record, "corrupt owned record");
    return record;
  }
  if (damage === "missing") {
    await git(f.cwd, "update-ref", "-d", baseline.checkpoint.ref);
    return undefined;
  }
  const record = join(baseline.checkpoint.gitDir, "pi-review-gate", "checkpoints", baseline.checkpoint.windowId, `arm-${baseline.checkpoint.armId}`, "record.json");
  await writeFile(record, "corrupt owned record");
  return record;
}

/** Edit the saved sidecar and re-sign it, as an authentic earlier save. */
async function rewriteSidecar(f: Fixture, change: (state: any) => void): Promise<string> {
  const saved = JSON.parse(await readFile(f.store.path, "utf8"));
  change(saved.state);
  const { integritySha256: _hash, ...unsigned } = saved;
  saved.integritySha256 = createHash("sha256").update(stableJsonForTest(unsigned)).digest("hex");
  const text = `${JSON.stringify(saved)}\n`;
  await writeFile(f.store.path, text);
  return text;
}
/** A closed review kept only for reviewer questions: no pending Primary work,
 * so its checkpoint damage keeps the store's fresh-start cutover. */
function closeForQuestions(state: any): void {
  state.lastQuestionWindow = state.reviewWindow;
  delete state.reviewWindow;
}

for (const kind of ["git", "raw"] as const) {
  test(`${kind}: actual hooks restore original compact descriptor, then review only post-capture edits`, async () => {
    const f = await fixture(kind === "git");
    try {
      const beforeStatus = kind === "git" ? await git(f.cwd, "status", "--porcelain=v1") : undefined;
      const { baseline } = await arm(f);
      assert.equal(baseline.kind, kind);
      if (kind === "git") assert.equal(await git(f.cwd, "status", "--porcelain=v1"), beforeStatus);
      const armedSidecar = JSON.parse(await readFile(f.store.path, "utf8")) as {
        state: { reviewWindow: { baseline: { descriptor: unknown }; activeExchange: { baseline: { $checkpointRef: unknown } } } };
      };
      assert.deepEqual(armedSidecar.state.reviewWindow.baseline.descriptor, baseline);
      assert.ok(armedSidecar.state.reviewWindow.activeExchange.baseline.$checkpointRef);
      assert.doesNotMatch(JSON.stringify(armedSidecar.state.reviewWindow.baseline), /"files"|contentB64|stagedPatchB64/);
      // Abandon the first hook map without settling or shutting down: exactly
      // the persisted session identity, config and workspace survive.
      const resumed = await activateSession(f, "reload");
      assert.match(resumed.notices.join("\n"), /restored conversation state revision/);
      const restored = (await f.store.restore(f.cwd))?.state.reviewWindow;
      assert.equal(restored?.reviewHistory.length, 0, "restart must not synthesize a pass");
      assert.deepEqual(restored?.baseline?.kind === "checkpoint" ? restored.baseline.descriptor : undefined, baseline);
      assert.equal(await readFile(f.callsPath, "utf8").catch(() => "missing"), "missing");
      await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
      await settle(f, resumed, "after restart reviewed edit");
    } finally { await f.cleanup(); }
  });
}

test("nested Git cwd restores its selected Pi root and reviews frozen repository-wide paths", async () => {
  const f = await fixture(true, true);
  try {
    const first = await activateSession(f);
    await trigger(first.hooks, "input", { cwd: f.cwd, source: "user", text: "edit sibling files" }, first.ctx);
    await trigger(first.hooks, "before_agent_start", { cwd: f.cwd }, first.ctx);
    const initial = (await f.store.restore(f.cwd))?.state.reviewWindow?.baseline;
    assert.equal(initial?.kind, "checkpoint");
    if (initial?.kind !== "checkpoint") throw new Error("missing nested Git checkpoint");
    assert.equal(initial.cwd, f.cwd, "persisted session baseline keeps the selected nested cwd");
    assert.equal(initial.descriptor.kind, "git");

    const resumed = await activateSession(f, "reload");
    assert.match(resumed.notices.join("\n"), /restored conversation state revision/);
    const restored = (await f.store.restore(f.cwd))?.state.reviewWindow?.baseline;
    assert.equal(restored?.kind === "checkpoint" ? restored.cwd : undefined, f.cwd);
    assert.deepEqual(restored?.kind === "checkpoint" ? restored.descriptor : undefined, initial.descriptor);
    await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
    await trigger(resumed.hooks, "tool_call", {
      cwd: f.cwd, toolName: "bash", input: { command: "printf changed > work.txt && printf changed > ../sibling.txt && touch ../eligible-sibling.txt" },
    }, resumed.ctx);
    await writeFile(join(f.cwd, "work.txt"), "nested work after restart sentinel\n");
    await writeFile(join(f.repoRoot, "sibling.txt"), "tracked sibling after restart sentinel\n");
    await writeFile(join(f.repoRoot, "eligible-sibling.txt"), "eligible sibling frozen sentinel\n");
    await writeFile(join(f.repoRoot, "ignored-parent.txt"), "ignored sibling must stay out\n");
    await triggerAgentEnd(resumed.hooks, {
      cwd: f.cwd, messages: [{ role: "assistant", content: "edited repository siblings" }],
    }, resumed.ctx);

    assert.equal(await readFile(f.callsPath, "utf8"), "1");
    assert.equal(await readFile(f.reviewerCwdPath, "utf8"), f.cwd, "reviewer child process stays in the selected nested cwd");
    assert.match(resumed.notices.join("\n"), /review gate: passed/);
    const window = (await f.store.restore(f.cwd))?.state.reviewWindow;
    const exchange = window?.exchanges.at(-1);
    assert.deepEqual(exchange?.workspaceChanges.map((change) => change.path).sort(), ["eligible-sibling.txt", "nested/work.txt", "sibling.txt"]);
    assert.match(exchange?.workspacePatch ?? "", /nested work after restart sentinel/);
    assert.match(exchange?.workspacePatch ?? "", /tracked sibling after restart sentinel/);
    assert.match(exchange?.workspacePatch ?? "", /eligible sibling frozen sentinel/);
    assert.doesNotMatch(exchange?.workspacePatch ?? "", /ignored-parent\.txt/);
    const prompt = await readFile(f.promptPath, "utf8");
    assert.ok(prompt.includes(`Workspace:\n${f.repoRoot}`));
    assert.ok(prompt.includes(`Selected Pi/reviewer process cwd: ${f.cwd}`));
    assert.match(prompt, /nested\/work\.txt/);
    assert.match(prompt, /nested work after restart sentinel/);
    assert.match(prompt, /sibling\.txt/);
    assert.match(prompt, /tracked sibling after restart sentinel/);
    assert.match(prompt, /eligible-sibling\.txt/);
    assert.match(prompt, /eligible sibling frozen sentinel/);
    assert.doesNotMatch(prompt, /ignored sibling must stay out/);
    assert.ok(window?.bundleDir);
    const manifest = JSON.parse(await readFile(join(window!.bundleDir!, "manifest.json"), "utf8"));
    assert.equal(manifest.workspace, f.repoRoot);
    assert.equal(manifest.selectedCwd, f.cwd);
    const metadata = JSON.parse(await readFile(join(window!.bundleDir!, "reviews", "0001", "metadata.json"), "utf8"));
    assert.equal(metadata.cwd, f.cwd);
    assert.equal(metadata.workspaceRoot, f.repoRoot);
    const evidence = JSON.parse(await readFile(join(window!.bundleDir!, "reviews", "0001", "evidence.json"), "utf8"));
    assert.ok(evidence.changedCandidatePaths.includes("nested/work.txt"));
    assert.ok(evidence.changedCandidatePaths.includes("sibling.txt"));
    assert.ok(evidence.changedCandidatePaths.includes("eligible-sibling.txt"));
    assert.ok(evidence.candidates.some((candidate: { path: string }) => candidate.path === "nested/work.txt"));
    assert.ok(evidence.candidates.some((candidate: { path: string }) => candidate.path === "sibling.txt"));
    assert.ok(evidence.candidates.some((candidate: { path: string }) => candidate.path === "eligible-sibling.txt"));
    const expectedEventPaths = ["eligible-sibling.txt", "nested/work.txt", "sibling.txt"];
    const evidenceEvent = evidence.events.find((event: { phase: string; toolName: string }) => event.phase === "tool_call" && event.toolName === "bash");
    assert.deepEqual(evidenceEvent?.candidatePaths.slice().sort(), expectedEventPaths);
    assert.match(evidenceEvent?.detail ?? "", /\.\.\/sibling\.txt/, "the original command remains in audit detail");
    const exchangeEvents = JSON.parse(await readFile(join(window!.bundleDir!, "exchanges", "0001", "tool-events.json"), "utf8"));
    const exchangeEvent = exchangeEvents.find((event: { phase: string; toolName: string }) => event.phase === "tool_call" && event.toolName === "bash");
    assert.deepEqual(exchangeEvent?.candidatePaths.slice().sort(), expectedEventPaths);
    assert.match(exchangeEvent?.detail ?? "", /\.\.\/sibling\.txt/, "exchange tool-event detail preserves the original command");
    const exchangeMarkdown = await readFile(join(window!.bundleDir!, "exchanges", "0001", "tool-events.md"), "utf8");
    assert.match(exchangeMarkdown, /paths=nested\/work\.txt,sibling\.txt,eligible-sibling\.txt/);
  } finally { await f.cleanup(); }
});

for (const kind of ["raw", "git"] as const) for (const damage of ["corrupt", "missing"] as const) for (const fallback of ["On", "Off"] as const) {
  test(`${kind}: ${damage} checkpoint keeps the pending review across restarts; fallback ${fallback} settles it`, async (t) => {
    const f = await fixture(kind === "git", false, { evidence: { snapshotFailureFallback: fallback === "On" } });
    try {
      const { rt, baseline } = await arm(f);
      assert.equal(baseline.kind, kind);
      await observedWrite(f, rt, "before-restart", "edit already present before restart\n");
      // The run ended but the process stopped before its settlement review.
      await trigger(rt.hooks, "agent_end", turnEnd(f), rt.ctx);
      await rewriteSidecar(f, (state) => state.pendingModelDeliveries.push({
        deliveryId: "queued-before-restart", kind: "review_authorization", channel: "follow_up",
        message: "queued before restart", status: "queued", createdAt: "old",
      }));
      const before = (await f.store.restore(f.cwd))!.state.reviewWindow!;
      assert.ok(before.evidence.events.length > 0);
      const record = await damageCheckpoint(f, baseline, damage);

      const capture = t.mock.method(checkpoints, "captureReviewCheckpoint");
      const release = t.mock.method(checkpoints, "releaseReviewCheckpoint");
      let resumed!: Runtime;
      // Restoring changes nothing, so a second restart finds the same review.
      for (const restart of [1, 2]) {
        resumed = await activateSession(f, "reload");
        const notices = resumed.notices.join("\n");
        assert.match(notices, /WARNING: review gate: the pending review's saved checkpoint could not be verified after restart \([a-z_]+\)/);
        assert.match(notices, fallback === "On" ? /fallback reviews the observed tool evidence with Tools only/ : /stays unreviewed because the snapshot-failure fallback is Off/);
        assert.match(notices, /restored conversation state revision/);
        assert.doesNotMatch(notices, /previous review cannot resume|fresh checkpoint|review gate: passed/);
        assert.deepEqual(await quarantined(f), []);
        const saved = (await retained(f))!;
        assert.ok(saved.unavailableCheckpointReason);
        assert.deepEqual(saved.state.reviewWindow!.baseline, before.baseline);
        assert.deepEqual(saved.state.reviewWindow!.activeExchange, before.activeExchange);
        assert.deepEqual(saved.state.reviewWindow!.evidence, before.evidence);
        assert.deepEqual(saved.state.reviewWindow!.reviewHistory, []);
        assert.equal(saved.state.pendingModelDeliveries.find((d) => d.deliveryId === "queued-before-restart")?.status, "delivered");
        assert.equal(resumed.sent.length, restart === 1 ? 1 : 0, "an independent queued delivery is sent exactly once");
      }
      await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
      assert.equal(await calls(f), "missing");
      await triggerAgentEnd(resumed.hooks, turnEnd(f), resumed.ctx);

      assert.equal(capture.mock.callCount(), 0, "no checkpoint is captured over the pending work");
      const notices = resumed.notices.join("\n");
      assert.match(notices, /Cause: verifying baseline failed/);
      const window = (await retained(f))!.state.reviewWindow!;
      if (fallback === "On") {
        assert.equal(await calls(f), "1");
        const prompt = await readFile(f.promptPath, "utf8");
        assert.match(prompt, /Tools only \(snapshot-failure fallback\)/);
        assert.match(prompt, /edit already present before restart/, "work from before the restart is reviewed");
        assert.equal(window.id, before.id);
        assert.equal(window.reviewHistory.length, 1);
        assert.ok(window.baseline?.kind === "tool" && window.baseline.fallback, "the failed record is never the response basis");
      } else {
        assert.equal(await calls(f), "missing");
        assert.match(notices, /not be reviewed or reported as reviewed|no snapshot coverage/i);
        assert.doesNotMatch(notices, /review gate: passed/);
        assert.deepEqual(window.baseline, before.baseline);
        assert.deepEqual(window.reviewHistory, [], "unreviewed work records no verdict");
        assert.ok(window.evidence.events.length >= before.evidence.events.length);
        assert.equal(release.mock.callCount(), 0);
      }
      if (record) assert.equal(await readFile(record, "utf8").catch(() => "missing"),
        damage === "missing" ? "missing" : "corrupt owned record", "the damaged record is left in place");
    } finally { await f.cleanup(); }
  });
}

test("configured Tools only reviews restored evidence, and a failed restart warning never discards the review", async (t) => {
  const f = await fixture(false, false, { evidence: { snapshotFailureFallback: true } });
  try {
    const { rt, baseline } = await arm(f);
    await observedWrite(f, rt, "before-restart", "edit already present before restart\n");
    await trigger(rt.hooks, "agent_end", turnEnd(f), rt.ctx);
    const before = (await f.store.restore(f.cwd))!.state.reviewWindow!;
    await damageCheckpoint(f, baseline, "missing");
    const configPath = process.env.PI_REVIEW_GATE_CONFIG!;
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.review.evidence.primaryToolOnly = true;
    await writeFile(configPath, JSON.stringify(config));
    const capture = t.mock.method(checkpoints, "captureReviewCheckpoint");

    const resumed = createSessionRuntime(sessionId, f.sessionFile, f.cwd);
    let warning: string | undefined;
    resumed.ctx.ui.notify = (message: string) => {
      if (/saved checkpoint could not be verified/.test(message)) {
        warning = message;
        throw new Error("injected notifier failure");
      }
      return resumed.notices.push(message);
    };
    await activate(resumed.pi);
    await trigger(resumed.hooks, "session_start", { type: "session_start", reason: "reload" }, resumed.ctx);
    assert.match(warning ?? "", /Tools only is active, so the next review uses the observed tool evidence instead/);
    assert.match(resumed.notices.join("\n"), /restored conversation state revision/);
    assert.deepEqual((await retained(f))!.state.reviewWindow!.baseline, before.baseline);

    await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
    await triggerAgentEnd(resumed.hooks, turnEnd(f), resumed.ctx);
    assert.equal(capture.mock.callCount(), 0);
    assert.equal(await calls(f), "1");
    assert.match(await readFile(f.promptPath, "utf8"), /edit already present before restart/);
    assert.equal((await retained(f))!.state.reviewWindow!.baseline?.kind, "tool");
  } finally { await f.cleanup(); }
});

for (const fallback of ["On", "Off"] as const) {
  test(`restart after requested changes keeps the original finding and correction budget; fallback ${fallback}`, async (t) => {
    const f = await fixture(false, false, { needsChanges: true, maxCorrectionCycles: 1, evidence: { snapshotFailureFallback: fallback === "On" } });
    try {
      const { rt, baseline } = await arm(f);
      await observedWrite(f, rt, "first", "first attempt\n");
      await triggerAgentEnd(rt.hooks, turnEnd(f), rt.ctx);
      assert.equal(await calls(f), "1");
      const before = (await f.store.restore(f.cwd))!.state.reviewWindow!;
      assert.equal(before.reviewHistory[0]!.verdict, "needs_changes");
      assert.equal(before.correctionCycles, 1);
      assert.notDeepEqual(before.activeExchange!.baseline, before.baseline, "the response has its own intact checkpoint");
      await damageCheckpoint(f, baseline, "missing");

      const capture = t.mock.method(checkpoints, "captureReviewCheckpoint");
      const resumed = await activateSession(f, "reload");
      const restored = (await retained(f))!.state.reviewWindow!;
      assert.deepEqual(restored.reviewHistory, before.reviewHistory);
      assert.equal(restored.correctionCycles, 1);
      assert.deepEqual(restored.baseline, before.baseline);
      assert.deepEqual(restored.activeExchange, before.activeExchange);
      await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
      await observedWrite(f, resumed, "correction", "second attempt\n");
      await writeFile(f.promptPath, "");
      await triggerAgentEnd(resumed.hooks, turnEnd(f), resumed.ctx);

      assert.equal(capture.mock.callCount(), 0);
      const after = (await retained(f))!.state.reviewWindow!;
      assert.equal(after.id, before.id);
      assert.deepEqual(after.reviewHistory[0], before.reviewHistory[0]);
      assert.equal(after.correctionCycles, 1);
      if (fallback === "On") {
        assert.equal(await calls(f), "2");
        const prompt = await readFile(f.promptPath, "utf8");
        assert.match(prompt, new RegExp(FINDING));
        assert.match(prompt, /second attempt/);
        assert.equal(after.reviewHistory.length, 2);
        assert.equal(after.reviewHistory[1]!.disposition, "sent_at_cap", "the restart grants no extra correction");
        assert.ok(after.lastCappedFollowUp);
      } else {
        assert.equal(await calls(f), "1");
        assert.equal(after.reviewHistory.length, 1, "the finding stays unresolved");
        assert.deepEqual(after.baseline, before.baseline);
      }
      assert.doesNotMatch(resumed.notices.join("\n"), /review gate: passed/);
    } finally { await f.cleanup(); }
  });
}

for (const mismatch of ["workspace", "conversation"] as const) {
  test(`a different ${mismatch} inherits nothing from a pending review with a damaged checkpoint`, async () => {
    const f = await fixture(false, false, { needsChanges: true });
    try {
      const { rt, baseline } = await arm(f);
      await observedWrite(f, rt, "first", "first attempt\n");
      await triggerAgentEnd(rt.hooks, turnEnd(f), rt.ctx);
      await damageCheckpoint(f, baseline, "missing");
      const sidecar = await readFile(f.store.path, "utf8");
      const cwd = mismatch === "workspace" ? join(f.root, "other") : f.cwd;
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "work.txt"), "other baseline\n");

      const other = createSessionRuntime(mismatch === "conversation" ? "another-conversation" : sessionId, f.sessionFile, cwd);
      await activate(other.pi);
      await trigger(other.hooks, "session_start", { type: "session_start", reason: "startup" }, other.ctx);
      const notices = other.notices.join("\n");
      assert.match(notices, mismatch === "workspace" ? /belongs to a different working directory/ : /persisted conversation state was not restored/);
      assert.doesNotMatch(notices, /pending review's saved checkpoint/);
      assert.equal(other.sent.length, 0);
      const kept = mismatch === "workspace" ? join(f.root, "session", (await quarantined(f))[0]!) : f.store.path;
      assert.equal(await readFile(kept, "utf8"), sidecar, "the original review stays preserved");

      await writeFile(f.promptPath, "");
      await trigger(other.hooks, "input", { cwd, source: "user", text: "unrelated request" }, other.ctx);
      await trigger(other.hooks, "before_agent_start", { cwd }, other.ctx);
      await observedWrite({ ...f, cwd }, other, "other", "other edit\n");
      await triggerAgentEnd(other.hooks, turnEnd({ ...f, cwd }), other.ctx);
      assert.equal(await calls(f), "2", "the new session reviews its own work");
      const prompt = await readFile(f.promptPath, "utf8");
      assert.match(prompt, /other edit/);
      assert.doesNotMatch(prompt, new RegExp(`${FINDING}|first attempt|edit work and binary only`));
    } finally { await f.cleanup(); }
  });
}

for (const [kind, damage] of [
  ["raw", "corrupt"], ["raw", "missing"], ["git", "corrupt"], ["git", "missing"],
] as const) {
  test(`${kind}: ${damage} closed question checkpoint preserves old evidence and reviews only edits after fresh restart capture`, async () => {
    const f = await fixture(kind === "git");
    try {
      const { baseline } = await arm(f);
      assert.equal(baseline.kind, kind);
      // The authenticated old review has a queued pass that must never be
      // replayed after its checkpoint is lost.
      const sidecar = await rewriteSidecar(f, (state) => {
        state.reviewWindow.reviewHistory.push({
          sequence: 1, source: "automatic", disposition: "sent_for_observation",
          verdict: "pass", reviewerResults: [],
        });
        state.pendingModelDeliveries.push({
          deliveryId: "old-pass", kind: "review_authorization", channel: "follow_up",
          message: "stale old pass", status: "queued", createdAt: "old",
        });
        closeForQuestions(state);
      });
      await writeFile(join(f.cwd, "work.txt"), "edit already present before restart\n");
      const damagedRecord = await damageCheckpoint(f, baseline, damage);
      const resumed = await activateSession(f, "reload");
      assert.match(resumed.notices.join("\n"), /previous review cannot resume/);
      assert.match(resumed.notices.join("\n"), /Already-present edits become the new baseline/);
      assert.doesNotMatch(resumed.notices.join("\n"), /review gate: passed/);
      assert.equal(resumed.sent.length, 0, "old queued authorization cannot be delivered");
      const preserved = await quarantined(f);
      assert.equal(preserved.length, 1);
      assert.equal(await readFile(join(f.root, "session", preserved[0]!), "utf8"), sidecar);
      if (damagedRecord) {
        assert.equal(await readFile(damagedRecord, "utf8").catch(() => "missing"),
          damage === "missing" ? "missing" : "corrupt owned record", "old owned record was not released");
      }
      const fresh = (await f.store.restore(f.cwd))?.state;
      assert.equal(fresh?.pendingModelDeliveries.find((d) => d.deliveryId === "old-pass")?.status, "cancelled");
      assert.equal(fresh?.reviewWindow?.reviewHistory.length, 0);
      assert.equal(fresh?.reviewWindow?.baseline?.kind, "checkpoint");
      assert.notDeepEqual(fresh?.reviewWindow?.baseline?.kind === "checkpoint" ? fresh.reviewWindow.baseline.descriptor : undefined, baseline);
      assert.equal(await calls(f), "missing");
      await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
      const window = await settle(f, resumed, "post-reset reviewed edit");
      assert.doesNotMatch(window.exchanges.at(-1)?.workspacePatch ?? "", /\+edit already present before restart/);
      assert.doesNotMatch(await readFile(f.promptPath, "utf8"), /\+edit already present before restart/);
      assert.equal(resumed.sent.some((message) => JSON.stringify(message).includes("stale old pass")), false);
    } finally { await f.cleanup(); }
  });
}

for (const failure of ["quarantine", "fresh save"] as const) {
  test(`${failure} failure blocks both agent settlement and manual review after closed question checkpoint damage`, async () => {
    const f = await fixture(false);
    const quarantine = SessionStateStore.prototype.quarantine;
    const save = SessionStateStore.prototype.save;
    try {
      const { baseline } = await arm(f);
      assert.equal(baseline.kind, "raw");
      const original = await rewriteSidecar(f, closeForQuestions);
      await damageCheckpoint(f, baseline, "missing");
      if (failure === "quarantine") {
        SessionStateStore.prototype.quarantine = async function () {
          if (this.path === f.store.path) throw Object.assign(new Error("injected quarantine failure"), { code: "EIO" });
          return quarantine.call(this);
        };
      } else {
        let injected = false;
        SessionStateStore.prototype.save = async function (state, associations, config) {
          const next = state.reviewWindow?.baseline;
          if (!injected && this.path === f.store.path && next?.kind === "checkpoint"
            && JSON.stringify(next.descriptor) !== JSON.stringify(baseline)) {
            injected = true;
            throw Object.assign(new Error("injected fresh save failure"), { code: "EIO" });
          }
          return save.call(this, state, associations, config);
        };
      }
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
      const resumed = await activateSession(f, "reload", commands);
      assert.match(resumed.notices.join("\n"), failure === "quarantine"
        ? /could not be quarantined|persisted conversation state was not restored/
        : /fresh checkpoint could not be durably captured/);
      assert.doesNotMatch(resumed.notices.join("\n"), /review gate: passed/);
      assert.equal(await readFile(f.store.path, "utf8").catch(() => "missing"),
        failure === "quarantine" ? original : "missing", "no failed restart may overwrite the old sidecar");
      if (failure === "fresh save") {
        const preserved = (await readdir(join(f.root, "session"))).filter((name) => name.includes(SESSION_STATE_QUARANTINE_MARKER));
        assert.equal(preserved.length, 1);
        assert.equal(await readFile(join(f.root, "session", preserved[0]!), "utf8"), original);
      }
      assert.ok(commands.has("review-now"));
      await commands.get("review-now")!("", resumed.ctx);
      await commands.get("review-continue")!("", resumed.ctx);
      await commands.get("ask-reviewer")!("test", resumed.ctx);
      await commands.get("ask-reviewer-interactive")!("test", resumed.ctx);
      assert.match(resumed.notices.join("\n"), /\/review-now blocked/);
      await assert.rejects(trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx), /fresh checkpoint restart failed/);
      // Even an unexpected settlement without a new agent start cannot pass.
      await writeFile(join(f.cwd, "work.txt"), "changed after failed restart\n");
      await triggerAgentEnd(resumed.hooks, { cwd: f.cwd, messages: [{ role: "assistant", content: "edit" }] }, resumed.ctx);
      assert.equal(await readFile(f.callsPath, "utf8").catch(() => "missing"), "missing");
      assert.equal(resumed.sent.length, 0);
      assert.doesNotMatch(resumed.notices.join("\n"), /review gate: passed/);
    } finally {
      SessionStateStore.prototype.quarantine = quarantine;
      SessionStateStore.prototype.save = save;
      await f.cleanup();
    }
  });
}

// #1200: running out of time proves no damage, so a restart capture timeout
// takes the ordinary initial-capture policy; every other failure still blocks.
for (const outcome of ["timeout On", "timeout Off", "timeout Tools only", "other failure"] as const) {
  test(`damaged closed question checkpoint restart capture ${outcome}`, async (t) => {
    const f = await fixture(false);
    try {
      const { baseline } = await arm(f);
      await rewriteSidecar(f, closeForQuestions);
      await damageCheckpoint(f, baseline, "missing");
      const configPath = process.env.PI_REVIEW_GATE_CONFIG!;
      const saved = JSON.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, JSON.stringify({ ...saved, reviewCaptureTimeoutMs: 1234,
        review: { ...saved.review, evidence: { snapshotFailureFallback: outcome !== "timeout Off", primaryToolOnly: outcome === "timeout Tools only" } } }));
      const budgets: unknown[] = [];
      const capture = t.mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof checkpoints.captureReviewCheckpoint>) => {
        budgets.push(args[2]?.reviewCaptureTimeoutMs);
        return { status: "failed" as const, reason: "raw_checkpoint_failed" as const, evidenceCaptureFailure: true as const,
          detail: outcome === "other failure" ? "raw review-evidence acquisition failed" : "Review checkpoint capture timed out after 1234 ms." };
      });
      const resumed = await activateSession(f, "reload");
      const notices = resumed.notices.join("\n");
      assert.deepEqual(budgets, [1234]);
      assert.doesNotMatch(notices, /fresh checkpoint captured|review gate: passed/);
      if (outcome === "other failure") {
        assert.match(notices, /fresh checkpoint could not be durably captured/);
        await assert.rejects(trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx), /fresh checkpoint restart failed/);
        return;
      }
      if (outcome === "timeout Tools only") {
        assert.match(notices, /timed out after 1234 ms\. Tools only remains active/);
        return;
      }
      assert.match(notices, /Cause: baseline capture failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/);
      assert.match(notices, outcome === "timeout On" ? /Review evidence method: Tools only \(snapshot-failure fallback\)/ : /Review disabled for this turn/);
      capture.mock.restore();
      await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
      const armed = (await f.store.restore(f.cwd))?.state.reviewWindow?.baseline;
      if (outcome === "timeout On") assert.ok(armed?.kind === "tool" && armed.fallback, "the session latch applies without a capture retry");
      else await settle(f, resumed, "reviewed after the Off retry");
    } finally { await f.cleanup(); }
  });
}

test("authentic old-format review window cuts over without migrating or replaying its pass", async () => {
  const f = await fixture(false);
  try {
    await arm(f);
    const sidecar = JSON.parse(await readFile(f.store.path, "utf8")) as {
      version: number; reviewerSelectionDigest?: string; integritySha256: string;
      state: { reviewWindow: {
        baseline: unknown; baselineArmed?: boolean; activeExchange: { baseline?: unknown }; reviewHistory: unknown[];
      }; pendingModelDeliveries: unknown[] };
    };
    sidecar.version = 3;
    sidecar.state.reviewWindow.baseline = {
      cwd: f.cwd, capturedAt: "old", files: [], omissions: [], omissionsTruncated: false,
    };
    delete sidecar.state.reviewWindow.activeExchange.baseline;
    delete sidecar.state.reviewWindow.baselineArmed;
    sidecar.state.reviewWindow.reviewHistory = [{
      sequence: 1, source: "automatic", disposition: "sent_for_observation", verdict: "pass", reviewerResults: [],
    }];
    sidecar.state.pendingModelDeliveries = [{
      deliveryId: "old", kind: "review_authorization", channel: "follow_up",
      message: "old pass", status: "queued", createdAt: "now",
    }];
    delete sidecar.reviewerSelectionDigest;
    const { integritySha256: _oldHash, ...unsigned } = sidecar;
    sidecar.integritySha256 = createHash("sha256").update(stableJsonForTest(unsigned)).digest("hex");
    await writeFile(f.store.path, JSON.stringify(sidecar));
    // A pre-existing edit at cutover belongs to the new baseline, not to an
    // old claimed pass or to a reconstructed diff from the retired format.
    await writeFile(join(f.cwd, "work.txt"), "before cutover edit\n");
    const resumed = await activateSession(f, "reload");
    assert.match(resumed.notices.join("\n"), /restored conversation state revision/);
    assert.equal(resumed.sent.length, 0, "old queued review authorization is never delivered");
    assert.equal(await readFile(f.callsPath, "utf8").catch(() => "missing"), "missing");
    const cutover = (await f.store.restore(f.cwd))?.state;
    assert.equal(cutover?.reviewWindow, undefined, "old review and its fake pass were dropped");
    assert.equal(cutover?.pendingModelDeliveries[0]?.status, "cancelled");
    await trigger(resumed.hooks, "input", { cwd: f.cwd, source: "user", text: "review new changes" }, resumed.ctx);
    await trigger(resumed.hooks, "before_agent_start", { cwd: f.cwd }, resumed.ctx);
    const fresh = (await f.store.restore(f.cwd))?.state.reviewWindow;
    assert.equal(fresh?.reviewHistory.length, 0, "fresh window must not carry old verdict");
    assert.equal(fresh?.baseline?.kind, "checkpoint");
    assert.equal(fresh?.baseline?.kind === "checkpoint" ? fresh.baseline.descriptor.kind : undefined, "raw");
    const window = await settle(f, resumed, "post cutover reviewed edit");
    assert.match(window.exchanges.at(-1)?.workspacePatch ?? "", /post cutover reviewed edit/);
    assert.doesNotMatch(window.exchanges.at(-1)?.workspacePatch ?? "", /\+before cutover edit/);
    const stored = await readFile(f.store.path, "utf8");
    assert.doesNotMatch(stored, /"files"\s*:/, "new window never migrates old inline snapshot");
  } finally { await f.cleanup(); }
});
