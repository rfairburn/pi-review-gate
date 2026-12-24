// #1220: confirmed user input prevents or interrupts only an unfinished Pi
// automatic review. The first half drives the review-turn coordinator with the
// review core replaced at its module boundary, so input lands at exact points
// of the settlement. The second half drives the extension entrypoint with fake
// hosts and a local fake reviewer process (no provider), covering the actual
// `input` hook including queued sources. Both use only fake hosts.
import assert from "node:assert/strict";
import { killedChildUnconfirmed } from "../src/checkpoint/errors";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createReviewTurnCoordinator } from "../src/activation/review-turn";
import { queueModelDelivery } from "../src/durable-delivery";
import { activate } from "../src/index";
import { setNativeEditorHost } from "../src/native-editor-bridge";
import { createBridgeUi, fakeHost, fakeKeybindingsManager, type FakeBridgeEditor } from "./bridge-fakes";
import * as review from "../src/review";
import type { ReviewRunInput, ReviewRunOutput } from "../src/review";
import { createReviewCancellationCoordinator } from "../src/review-cancellation";
import * as transmissionPass from "../src/review-transmission-pass";
import { formatSessionPeerMessage } from "../src/session-host/session-peer";
import { createState, rememberUserRequest } from "../src/state";
import * as transmission from "../src/transmission";
import { reapAll } from "../src/background-shell";
import { fakeNeedsChangesConfig } from "./helpers";
import {
  indexTestConfig,
  testActivation,
  trigger,
  triggerAgentEnd,
  triggerResults,
  waitForCondition,
  waitForFile,
} from "./entrypoint-harness";

const B = "please also keep the API name stable";
const INTERRUPTED = /automatic review interrupted by new user input; no verdict was recorded/;
const PREVENTED = /automatic review not started because new user input arrived/;

function fixture(t: TestContext) {
  const state = createState();
  rememberUserRequest(state, "implement the change");
  const window = state.reviewWindow!;
  const baseline = { kind: "tool" as const, cwd: process.cwd(), capturedAt: new Date().toISOString() };
  window.baseline = baseline;
  const config = { ...fakeNeedsChangesConfig(), maxCorrectionCycles: 3 };
  const notices: string[] = [];
  const sent: string[] = [];
  let onNotice: (message: string) => void = () => {};
  const aborts: unknown[] = [];
  const pi = {
    ui: { notify(message: string) { notices.push(message); onNotice(message); } },
    notify(message: string) { notices.push(message); onNotice(message); },
    sendMessage() {},
    sendUserMessage(message: string) { sent.push(message); },
    // The provider run is never cancelled by an interruption.
    abort() { aborts.push(new Error("provider abort")); },
  };
  const cancellation = createReviewCancellationCoordinator();
  const coordinator = createReviewTurnCoordinator({
    pi, state, config, cancellation,
    scopedModels: () => [], isSessionActive: () => true, observeCwd() {}, cwd: () => process.cwd(),
    syncExecutionContext() {}, checkpointRestartBlocked: () => undefined, effectiveReviewConfig: () => config,
    persist: async () => {}, persistAutomaticDelivery: async () => true,
    backgroundShell: () => undefined,
    reviewReadiness: () => [], reviewActivityRevision: () => 1,
    pendingReviewWakes: () => [],
    reapplyDeferredTools() {},
    orchestratorTurns: { hasRunsInFlight: () => false, noteMessageObserved: () => false, noteMessageArmingFailed() {} },
  });
  t.after(() => coordinator.resetForShutdown());

  let released = 0;
  const reviewed = (verdict: "pass" | "needs_changes" = "pass"): ReviewRunOutput => {
    const result = verdict === "pass"
      ? { reviewerId: "gate", verdict, summary: "looks good", findings: [] }
      : { reviewerId: "gate", verdict, summary: "fix it", findings: [
        { severity: "blocking" as const, file: "index.ts", line: 1, issue: "missing guard", recommendation: "add it" }] };
    return {
      changed: true, changes: [], evidenceMethod: "tool-only", result, reviewerResults: [result], reviewerDisplayLabels: {},
      reviewSequence: window.nextReviewSequence, bundleDir: "/unused/bundle", invocationDir: "/unused/invocation",
      reviewedBaseline: { ...baseline }, releaseReviewedBaseline: async () => { released += 1; },
    } as ReviewRunOutput;
  };
  const runs: ReviewRunInput[] = [];
  let during: (input: ReviewRunInput) => ReviewRunOutput | Promise<ReviewRunOutput> = () => reviewed();
  t.mock.method(review, "runReview", async (input: ReviewRunInput) => { runs.push(input); return await during(input); });
  let rendering = () => {};
  t.mock.method(transmissionPass, "renderReviewTransmissionMessage", async () => { rendering(); return "review result"; });
  t.mock.method(transmission, "createReviewTransmissionMessage", async () => "review result");
  t.mock.method(transmission, "deliverReviewTransmission", async (input: { deliver: () => Promise<boolean> }) => await input.deliver());

  /** What the index `input` hook does for held, confirmed user input. */
  const userInput = (message: string) => {
    state.queuedUserInputsDuringReview.push(message);
    queueModelDelivery(state, { kind: "queued_user_input", channel: "follow_up", message });
    coordinator.noteUserInput();
  };
  return {
    state, window, baseline, notices, sent, aborts, coordinator, cancellation, runs, reviewed, userInput,
    released: () => released,
    duringReview(run: typeof during) { during = run; },
    duringRender(run: () => void) { rendering = run; },
    onNotice(handler: (message: string) => void) { onNotice = handler; },
    settle: () => coordinator.onAgentSettled([{ ui: pi.ui }]),
    async turn() { await coordinator.armAgentRun([{ cwd: process.cwd() }]); await coordinator.onAgentSettled([{ ui: pi.ui }]); },
  };
}

function assertPendingWithEvidence(f: ReturnType<typeof fixture>, evidence: unknown) {
  assert.equal(f.state.reviewWindow, f.window, "the review window stays open");
  assert.equal(f.window.baseline, f.baseline, "the original baseline is retained");
  assert.equal(f.window.evidence, evidence, "the outstanding evidence is retained");
  assert.equal(f.window.reviewHistory.length, 0, "no verdict is recorded");
  assert.equal(f.state.pendingModelDeliveries.filter((entry) => entry.kind === "review_transmission").length, 0);
  assert.equal(f.state.reviewInProgress, false);
  assert.equal(f.state.reviewActivityToken, undefined);
}

function assertDeliveredOnce(f: ReturnType<typeof fixture>, messages: string[]) {
  assert.deepEqual(f.sent, messages, "each held input is delivered exactly once, in order");
  assert.deepEqual(f.state.queuedUserInputsDuringReview, []);
  assert.ok(f.state.pendingModelDeliveries.filter((entry) => entry.kind === "queued_user_input")
    .every((entry) => entry.status === "delivered"));
}

test("#1220 user input during the reviewer interrupts it, delivers once, and keeps the outstanding work", async (t) => {
  const f = fixture(t);
  const evidence = f.window.evidence;
  let signal: AbortSignal | undefined;
  f.duringReview((input) => {
    signal = input.signal;
    f.userInput(B);
    // A second confirmed input does not interrupt again or duplicate delivery.
    f.userInput("and the docs");
    return f.reviewed("needs_changes");
  });
  await f.turn();
  assert.equal(signal?.aborted, true);
  assert.equal(signal?.reason, "user_input");
  assertPendingWithEvidence(f, evidence);
  assertDeliveredOnce(f, [B, "and the docs"]);
  assert.equal(f.released(), 1, "the unrecorded after-state is released once");
  assert.equal(f.notices.filter((notice) => INTERRUPTED.test(notice)).length, 1);
  assert.doesNotMatch(f.notices.join("\n"), /review cancelled|were dropped|reviewer failed|changes requested/);
  assert.deepEqual(f.aborts, [], "the provider is not cancelled");
  assert.equal(f.cancellation.current(), undefined);

  // B's turn settles over the same window: A+B are reviewed together once.
  f.duringReview(() => f.reviewed());
  await f.turn();
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1]?.before, f.baseline, "the next review compares from A's baseline");
  assert.equal(f.runs[1]?.evidence, evidence, "and sees A's evidence with B's");
  assert.equal(f.window.reviewHistory.length, 1);
  assert.equal(f.window.reviewHistory[0]?.verdict, "pass");
  assert.deepEqual(f.sent, [B, "and the docs", "review result"]);
});

test("#1220 user input confirmed before the reviewer starts prevents it", async (t) => {
  const f = fixture(t);
  const evidence = f.window.evidence;
  await f.coordinator.armAgentRun([{ cwd: process.cwd() }]);
  const settling = f.settle();
  // The settlement holds input synchronously, before its first await.
  assert.equal(f.coordinator.isSettlementInputHoldActive(), true);
  f.userInput(B);
  await settling;
  assert.equal(f.runs.length, 0, "no reviewer starts");
  assertPendingWithEvidence(f, evidence);
  assertDeliveredOnce(f, [B]);
  assert.equal(f.notices.filter((notice) => PREVENTED.test(notice)).length, 1);
  assert.equal(f.coordinator.isSettlementInputHoldActive(), false);
});

test("#1220 input after the reviewer returns but before the verdict records still interrupts", async (t) => {
  const f = fixture(t);
  const evidence = f.window.evidence;
  f.duringRender(() => f.userInput(B));
  await f.turn();
  assertPendingWithEvidence(f, evidence);
  assertDeliveredOnce(f, [B]);
  assert.equal(f.released(), 1);
  assert.equal(f.notices.filter((notice) => INTERRUPTED.test(notice)).length, 1);
  assert.doesNotMatch(f.notices.join("\n"), /review gate: passed/);
});

for (const verdict of ["pass", "needs_changes"] as const) {
  test(`#1220 input after a recorded ${verdict} verdict does not cancel it; feedback precedes the input`, async (t) => {
    const f = fixture(t);
    let signal: AbortSignal | undefined;
    f.duringReview((input) => { signal = input.signal; return f.reviewed(verdict); });
    // Recorded before this notice; input now arrives after the verdict.
    f.onNotice((message) => { if (/review gate: (passed|changes requested)/.test(message)) f.userInput(B); });
    await f.turn();
    assert.equal(signal?.aborted, false, "the recorded review is not cancelled");
    assert.equal(f.window.reviewHistory.length, 1);
    assert.equal(f.window.reviewHistory[0]?.verdict, verdict);
    assert.deepEqual(f.sent, ["review result", B], "feedback is delivered, then the input once");
    assert.doesNotMatch(f.notices.join("\n"), INTERRUPTED);
    assert.equal(f.state.pendingModelDeliveries.find((entry) => entry.kind === "review_transmission")?.status, "delivered");
  });
}

test("#1220 queued input that is not confirmed user input keeps the held path", async (t) => {
  const f = fixture(t);
  let signal: AbortSignal | undefined;
  f.duringReview((input) => {
    signal = input.signal;
    // The index hook queues RPC, peer, and automation input without noting it.
    f.state.queuedUserInputsDuringReview.push(B);
    queueModelDelivery(f.state, { kind: "queued_user_input", channel: "follow_up", message: B });
    return f.reviewed("needs_changes");
  });
  await f.turn();
  assert.equal(signal?.aborted, false);
  assert.equal(f.window.reviewHistory.length, 1);
  assert.deepEqual(f.sent, ["review result", B]);
});

test("#1220 explicit cancellation is unchanged and later input cannot reinterpret it", async (t) => {
  const f = fixture(t);
  f.duringReview(() => {
    f.state.queuedUserInputsDuringReview.push(B);
    queueModelDelivery(f.state, { kind: "queued_user_input", channel: "follow_up", message: B });
    f.cancellation.current()!.requestCancel("manual");
    f.coordinator.noteUserInput();
    return f.reviewed();
  });
  await f.turn();
  assert.match(f.notices.join("\n"), /review cancelled/);
  assert.match(f.notices.join("\n"), /1 queued user input\(s\) were dropped/);
  assert.doesNotMatch(f.notices.join("\n"), INTERRUPTED);
  assert.deepEqual(f.sent, []);
});

test("#1220 an explicit cancellation after an interruption keeps cancellation semantics", async (t) => {
  const f = fixture(t);
  f.duringReview(() => {
    f.userInput(B);
    f.cancellation.current()!.requestCancel("manual");
    return f.reviewed();
  });
  await f.turn();
  assert.match(f.notices.join("\n"), /review cancelled/);
  assert.match(f.notices.join("\n"), /1 queued user input\(s\) were dropped/);
  assert.doesNotMatch(f.notices.join("\n"), INTERRUPTED);
  assert.deepEqual(f.sent, [], "the explicitly cancelled input is not resent");
  assert.equal(f.window.reviewHistory.length, 0);
});

test("#1220 a genuine failure racing an interruption stays visible and still releases the input once", async (t) => {
  const f = fixture(t);
  f.duringReview(() => {
    f.userInput(B);
    throw new Error("injected reviewer failure");
  });
  await f.turn();
  assert.match(f.notices.join("\n"), /automatic review failed.*injected reviewer failure/);
  assert.doesNotMatch(f.notices.join("\n"), /failure during cancellation/);
  assertDeliveredOnce(f, [B]);
  assert.equal(f.window.reviewHistory.length, 0);
});

test("#1202 a cancelled review still names a Git child that may be running", async (t) => {
  const f = fixture(t);
  f.duringReview(() => {
    f.cancellation.current()!.requestCancel("manual");
    throw killedChildUnconfirmed("exit");
  });
  await f.turn();
  assert.match(f.notices.join("\n"), /automatic review failed \(cleanup_unconfirmed: .*this turn was not reviewed/);
  assert.equal(f.window.reviewHistory.length, 0);
});

test("#1220 noting input with no held automatic settlement does nothing", async (t) => {
  const f = fixture(t);
  f.coordinator.noteUserInput();
  await f.turn();
  assert.equal(f.runs.length, 1);
  assert.equal(f.window.reviewHistory.length, 1);
  assert.doesNotMatch(f.notices.join("\n"), INTERRUPTED);
});

// ---------------------------------------------------------------------------
// Entrypoint: the actual `input` hook during a real (fake-process) review
// ---------------------------------------------------------------------------

async function entrypoint(t: TestContext, tui = false) {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-1220-"));
  t.after(async () => { reapAll(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, "index.ts"), "before\n", "utf8");
  const started = join(dir, "reviewer-started");
  const pidPath = join(dir, "reviewer-pid");
  const release = join(dir, "reviewer-release");
  const promptPath = join(dir, "reviewer-prompt");
  const invocations = join(dir, "reviewer-invocations");
  const configPath = join(dir, "review-gate.json");
  // The first invocation blocks until released (or killed); later ones dump the
  // prompt and pass. A local node process, never a provider.
  const script = [
    "const fs=require('node:fs');",
    `const inv=${JSON.stringify(invocations)};`,
    "const count=fs.existsSync(inv)?Number(fs.readFileSync(inv,'utf8')):0;",
    "fs.writeFileSync(inv,String(count+1));",
    `fs.writeFileSync(${JSON.stringify(pidPath)},String(process.pid));`,
    `fs.writeFileSync(${JSON.stringify(started)},String(count+1));`,
    "let prompt='';process.stdin.on('data',c=>prompt+=c);",
    "process.stdin.on('end',()=>{",
    `fs.appendFileSync(${JSON.stringify(promptPath)},prompt);`,
    "const emit=()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok',findings:[]}));",
    `if(count>0)return emit();`,
    `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);emit();}},10);`,
    "});",
  ].join("");
  await writeFile(configPath, JSON.stringify({
    ...indexTestConfig,
    externalAgents: { fake: { adapter: "generic-cli", command: process.execPath, args: [],
      review: { args: ["-e", script], timeoutMs: 60_000 } } },
    review: { activeReviewers: [{ source: "external", id: "fake" }] },
  }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = configPath;
  delete process.env.PI_REVIEW_GATE_DISABLED;

  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const notices: string[] = [];
  const sent: Array<{ message: string; options: unknown }> = [];
  const aborts: unknown[] = [];
  const editors: FakeBridgeEditor[] = [];
  const bridge = createBridgeUi({ keybindings: fakeKeybindingsManager(), drivers: [] });
  if (tui) {
    setNativeEditorHost(fakeHost(editors));
    t.after(() => setNativeEditorHost(undefined));
  }
  const ui = { ...(tui ? bridge.ui : {}), notify(message: string) { notices.push(message); } };
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    notify(message: string) { notices.push(message); },
    ui,
    sendUserMessage(message: string, options: unknown) { sent.push({ message, options }); },
  };
  // The host's provider-abort seam must never be used by an interruption.
  const ctx = { cwd: dir, ui, mode: tui ? "tui" : undefined, abort() { aborts.push("abort"); }, isIdle: () => true };
  await activate(pi, testActivation());
  if (tui) await trigger(hooks, "session_start", { type: "session_start", reason: "startup" }, ctx);
  await trigger(hooks, "input", { cwd: dir, text: "change index", source: "interactive" }, ctx);
  await trigger(hooks, "before_agent_start", { cwd: dir }, ctx);
  await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } }, ctx);
  await writeFile(join(dir, "index.ts"), "after A\n", "utf8");
  await trigger(hooks, "agent_end", { cwd: dir, ui }, ctx);
  const settling = trigger(hooks, "agent_settled", { cwd: dir, ui }, ctx);
  await waitForFile(started);
  const pid = Number(await readFile(pidPath, "utf8"));
  return {
    dir, hooks, notices, sent, aborts, ctx, ui, settling, pid, release, promptPath, invocations, editors, bridge,
    input: (text: string, source: string) => triggerResults(hooks, "input", { cwd: dir, text, source }, ctx),
    async reviewerStopped() {
      await waitForCondition(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    },
  };
}

test("#1220 Pi TUI submission interrupts before deferred input and leaves delivery to the host", async t => {
  const e = await entrypoint(t, true);
  e.editors.at(-1)!.onSubmit!(B);
  await e.settling;
  await e.reviewerStopped();
  assert.match(e.notices.join("\n"), INTERRUPTED);
  assert.deepEqual(e.bridge.state.chatSubmits, [B]);
  assert.deepEqual(e.sent, []);
  assert.deepEqual(e.aborts, []);
  assert.deepEqual(await e.input(B, "interactive"), []);
  await trigger(e.hooks, "before_agent_start", { cwd: e.dir }, e.ctx);
  await triggerAgentEnd(e.hooks, { cwd: e.dir, ui: e.ui }, e.ctx);
  assert.equal(await readFile(e.invocations, "utf8"), "2");
  const prompts = await readFile(e.promptPath, "utf8");
  const second = prompts.slice(prompts.lastIndexOf("Initial user request:"));
  assert.ok(second.includes(B));
  assert.match(second, /-before/);
  assert.match(second, /\+after A/);
  assert.ok(!e.sent.some(({ message }) => message === B));
});

for (const source of ["interactive", "user"] as const) {
  test(`#1220 entrypoint: ${source} input during review interrupts it, is delivered once, and A+B are reviewed together`, async (t) => {
    const e = await entrypoint(t);
    assert.deepEqual(await e.input(B, source), [{ action: "handled" }], "Pi does not also submit it");
    await e.settling;
    await e.reviewerStopped();
    assert.match(e.notices.join("\n"), INTERRUPTED);
    assert.doesNotMatch(e.notices.join("\n"), /review cancelled|were dropped|reviewer failed|review gate: passed/);
    assert.deepEqual(e.sent, [{ message: B, options: { deliverAs: "followUp" } }]);
    assert.deepEqual(e.aborts, [], "the provider is not cancelled");

    // Pi echoes the released follow-up as extension input, then runs B's turn.
    assert.deepEqual(await e.input(B, "extension"), []);
    await trigger(e.hooks, "before_agent_start", { cwd: e.dir }, e.ctx);
    await trigger(e.hooks, "tool_call", { cwd: e.dir, toolName: "write", input: { path: join(e.dir, "index.ts") } }, e.ctx);
    await writeFile(join(e.dir, "index.ts"), "after A and B\n", "utf8");
    await triggerAgentEnd(e.hooks, { cwd: e.dir, ui: e.ui }, e.ctx);
    assert.equal(await readFile(e.invocations, "utf8"), "2");
    const prompts = await readFile(e.promptPath, "utf8");
    const second = prompts.slice(prompts.lastIndexOf("Initial user request:"));
    assert.match(second, /change index/);
    assert.ok(second.includes(B), "the next review carries B's request");
    assert.match(second, /-before/, "and diffs from A's original baseline");
    assert.match(second, /\+after A and B/);
    assert.match(e.notices.join("\n"), /review gate: passed/);
    assert.equal(e.sent.filter((entry) => entry.message === B).length, 1, "B is never delivered twice");
  });
}

test("#1220 entrypoint: peer, RPC, and extension input during review leave it running", async (t) => {
  const e = await entrypoint(t);
  const peer = formatSessionPeerMessage({
    from: { hostId: "h", sessionId: "s", sessionName: "peer", harness: "pi", hostName: "host" },
    message: "peer says hi",
  } as Parameters<typeof formatSessionPeerMessage>[0]);
  assert.deepEqual(await e.input("automation follow-up", "extension"), [], "extension input is not held");
  assert.deepEqual(await e.input("rpc guidance", "rpc"), [{ action: "handled" }]);
  assert.deepEqual(await e.input(peer, "interactive"), [{ action: "handled" }]);
  await writeFile(e.release, "go", "utf8");
  await e.settling;
  await e.reviewerStopped();
  assert.match(e.notices.join("\n"), /review gate: passed/);
  assert.doesNotMatch(e.notices.join("\n"), INTERRUPTED);
  assert.deepEqual(e.sent.map((entry) => entry.message).slice(1), ["rpc guidance", peer], "held after the verdict, in order");
  assert.match(e.sent[0]?.message ?? "", /Gate verdict: pass/);
});
