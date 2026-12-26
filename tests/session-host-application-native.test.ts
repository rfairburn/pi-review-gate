/** #1309: what the operational log can say about a native row's held hooks.
 * Real captures, comparisons and reviewer processes; only the CLI is a fake. */
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_CONFIG, type ReviewGateConfig } from "../src/config";
import { applicationId, observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import { formatManagedPrompt } from "../src/session-host/native-managed-prompt";
import { NativeReviewTrace } from "../src/session-host/native-review-application-events";
import { createNativeReviewCoordinator, type NativeReviewBackgroundState,
  type NativeReviewCoordinatorDependencies } from "../src/session-host/native-review-coordinator";
import { takeNativeReviewHandoff } from "../src/session-host/native-review-handoff";
import { createNativeReviewLaneOwner } from "../src/session-host/native-review-lane-owner";
import { agentCatalog } from "./helpers";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

const ROW = "row-private-name";
const SESSION = "11111111-1111-4111-8111-111111111111";
const PROMPT = "secret-prompt-text";
const CLAIM = "secret-assistant-claim";
type Backend = "claude" | "codex";

async function setup(t: TestContext, backend: Backend, extra: Partial<NativeReviewCoordinatorDependencies> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-application-native-")));
  const workspace = join(root, "secret-workspace");
  const agentDir = join(root, "agent");
  const verdictFile = join(root, "verdict");
  const startedFile = join(root, "reviewer-started");
  await mkdir(workspace);
  await mkdir(agentDir);
  await writeFile(join(workspace, "index.ts"), "before\n");
  await writeFile(verdictFile, "pass");
  const script = `process.stdin.resume(); process.stdin.on("end", () => {
    const verdict = require("node:fs").readFileSync(${JSON.stringify(verdictFile)}, "utf8");
    if (verdict === "hold") {
      require("node:fs").writeFileSync(${JSON.stringify(startedFile)}, "");
      setInterval(() => {}, 1000);
      return;
    }
    process.stdout.write(JSON.stringify({ verdict, summary: "secret-summary", findings: verdict === "pass" ? [] : [
      { severity: "blocking", file: "index.ts", line: null, issue: "secret-finding", recommendation: "r" }] }));
  });`;
  const config: ReviewGateConfig = {
    ...DEFAULT_CONFIG, enabled: true, retainBundles: "never",
    externalAgents: agentCatalog({ id: "secret-reviewer", adapter: "generic-cli", command: process.execPath, args: [],
      review: { args: ["-e", script], timeoutMs: 20_000 } }),
    review: { ...DEFAULT_CONFIG.review, primaryReviewers: [{ source: "external", id: "secret-reviewer" }],
      primaryClaudeCodeEnabled: true, primaryCodexEnabled: true },
  };
  const state: { config: ReviewGateConfig | undefined; background: () => Promise<NativeReviewBackgroundState> } = {
    config, background: async () => ({ state: "idle" }),
  };
  const events: ObservedEvent[] = [];
  const stopObserving = observeApplicationEvents(event => { events.push(event); });
  const coordinator = createNativeReviewCoordinator({ backend, rowId: ROW, workspace, checkpointAgentDir: agentDir,
    readConfig: () => state.config, backgroundState: () => state.background(), ...extra });
  t.after(async () => {
    try { await coordinator.dispose(); } finally {
      stopObserving();
      await rm(root, { recursive: true, force: true });
    }
  });
  const request = (event: "UserPromptSubmit" | "Stop", turn: string, sessionId = SESSION) => ({
    backend, event, sessionId, ...(backend === "claude" ? { promptId: turn } : { turnId: turn }),
    ...(event === "Stop" ? { lastAssistantMessage: CLAIM } : { prompt: PROMPT }),
  });
  let edits = 0;
  return {
    agentDir, coordinator, events, state,
    prompt: (turn: string, scope?: Parameters<typeof coordinator.onReviewRequest>[2], text = PROMPT) =>
      coordinator.onReviewRequest({ ...request("UserPromptSubmit", turn), prompt: text }, new AbortController().signal, scope),
    stop: (turn: string, signal = new AbortController().signal, sessionId?: string) =>
      coordinator.onReviewRequest(request("Stop", turn, sessionId), signal),
    edit: async () => {
      await writeFile(join(workspace, "index.ts"), `after ${++edits}\n`);
      coordinator.noteToolActivity(SESSION, { toolName: "Write" });
    },
    verdict: (value: "pass" | "needs_changes" | "error" | "hold") => writeFile(verdictFile, value),
    reviewerStarted: async () => {
      const end = Date.now() + 15_000;
      while (!await access(startedFile).then(() => true, () => false)) {
        assert.ok(Date.now() < end, "the reviewer process started");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
    of: (event: ObservedEvent["event"], turn?: string) =>
      events.filter(item => item.event === event && (turn === undefined || item.correlationId === applicationId(turn))),
    last: (event: ObservedEvent["event"]) => {
      const found = events.filter(item => item.event === event).at(-1);
      assert.ok(found, `${event} was observed`);
      return found;
    },
  };
}

const step = (event: ObservedEvent) => `${event.event} ${event.outcome}`;

function gate(): { readonly wait: Promise<void>; open(): void } {
  let open!: () => void;
  return { wait: new Promise<void>(resolve => { open = resolve; }), open };
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1309: a ${backend} prompt and its Stops share one turn with real phase timing`, async t => {
    const h = await setup(t, backend);
    assert.equal((await h.prompt("turn-1")).action, "allow");
    await h.edit();
    await h.verdict("needs_changes");
    assert.equal((await h.stop("turn-1")).action, "block");
    const review = ["review.settle started", "review.capture started", "review.capture succeeded", "review.compare started",
      "review.compare changed", "review.invoke started", "review.invoke blocked"];
    assert.deepEqual(h.events.map(step), ["prompt.submit received", "review.capture started", "review.capture succeeded",
      "prompt.accept forwarded", ...review, "review.settle blocked", "review.complete sent"]);
    assert.deepEqual(h.of("review.capture").map(event => event.reason), ["initial", "initial", "settlement", "settlement"]);

    const [prompt, first] = [h.last("prompt.accept"), h.last("review.complete")];
    const invoked = h.last("review.invoke");
    const settled = h.last("review.settle");
    assert.equal(invoked.parentId, settled.executionId);
    assert.equal(h.of("review.invoke")[0]!.executionId, invoked.executionId);
    assert.equal(h.last("review.compare").count, 1);
    assert.ok(h.last("review.compare").durationMs! >= 0);
    assert.ok(invoked.durationMs! > 0 && invoked.durationMs! <= settled.durationMs! + 1);
    assert.ok(settled.durationMs! <= first.durationMs! + 1, "the hook's own total includes its settlement");
    assert.equal(settled.count, 1, "one changed file, never its path");
    assert.equal(settled.attempt, 1);

    await h.edit();
    await h.verdict("pass");
    assert.equal((await h.stop("turn-1")).action, "block", "a pass is delivered to the model too");
    assert.equal(h.last("review.settle").outcome, "passed");
    assert.equal(h.last("review.settle").attempt, 2);
    assert.deepEqual(new Set(h.events.map(event => event.correlationId)), new Set([applicationId("turn-1")]));
    assert.equal(new Set([prompt, first, h.last("review.complete")].map(event => event.executionId)).size, 3,
      "each hook of the turn stays distinguishable");
    for (const event of h.events) {
      assert.equal(event.backend, backend);
      assert.equal(event.sessionId, applicationId(ROW));
      assert.equal(event.conversationId, applicationId(SESSION));
    }
    assert.doesNotMatch(JSON.stringify(h.events), /secret|private|index\.ts|turn-1|11111111|Write/);
  });

  test(`#1309: a ${backend} prompt held behind a review names it and measures the wait`, async t => {
    const h = await setup(t, backend);
    await h.prompt("turn-1");
    await h.edit();
    const [entered, release] = [gate(), gate()];
    h.state.background = async () => { entered.open(); await release.wait; return { state: "running", count: 2 }; };
    const review = h.stop("turn-1");
    await entered.wait;
    const next = h.prompt("turn-2");
    const queued = h.last("prompt.queue");
    assert.equal(queued.reason, "previous-review");
    assert.equal(queued.correlationId, applicationId("turn-2"));
    assert.equal(queued.previousId, applicationId("turn-1"));
    assert.deepEqual(h.of("prompt.accept", "turn-2"), [], "nothing claims acceptance while it is held");
    await new Promise(resolve => setTimeout(resolve, 60));
    release.open();
    await Promise.all([review, next]);
    const settled = h.last("review.settle");
    assert.equal(step(settled), "review.settle deferred");
    assert.equal(settled.reason, "not-ready");
    assert.equal(settled.count, 2);
    assert.equal(h.last("review.complete").outcome, "empty");
    assert.deepEqual(h.of("review.invoke"), [], "a deferred review never claims a reviewer");
    const accepted = h.last("prompt.accept");
    assert.equal(accepted.correlationId, applicationId("turn-2"));
    assert.ok(accepted.waitMs! >= 40 && accepted.waitMs! <= accepted.durationMs!, `held ${accepted.waitMs} of ${accepted.durationMs}`);
    assert.ok(h.events.indexOf(settled) < h.events.indexOf(accepted));
  });
}

test("#1309: disconnects, timeouts and refused reviews keep their own outcomes", async t => {
  // Fired by hand, so a slow capture or reviewer cannot expire on its own.
  const deadlineMs = 3_600_001;
  let expire: (() => void) | undefined;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((run: () => void, delay?: number, ...args: []) => {
    const timer = schedule(run, delay, ...args);
    if (delay === deadlineMs) expire = () => { clearTimeout(timer); run(); };
    return timer;
  }) as typeof setTimeout);
  const h = await setup(t, "claude", { deadlineMs });
  await h.prompt("turn-1");
  await h.edit();
  h.state.background = async () => ({ state: "unknown", detail: "secret-detail" });
  await h.stop("turn-1");
  assert.equal(h.last("review.settle").reason, "busy-unknown");

  let entered = gate();
  h.state.background = () => { entered.open(); return new Promise(() => {}); };
  const hook = new AbortController();
  const dropped = h.stop("turn-1", hook.signal);
  await entered.wait;
  hook.abort(new Error("secret-reason"));
  await dropped;
  assert.deepEqual([h.last("review.settle").outcome, h.last("review.settle").reason], ["cancelled", "disconnected"]);
  assert.equal(h.last("review.complete").outcome, "disconnected");

  entered = gate();
  const late = h.stop("turn-1");
  await entered.wait;
  assert.ok(expire);
  expire();
  await late;
  assert.equal(h.last("review.complete").outcome, "timeout");
  assert.equal(h.last("review.complete").level, "warn");
  await h.prompt("turn-1");
  assert.deepEqual([h.last("review.settle").outcome, h.last("review.settle").reason], ["cancelled", "timeout"]);

  h.state.background = async () => ({ state: "idle" });
  await h.verdict("error");
  await h.stop("turn-1");
  assert.equal(h.last("review.invoke").outcome, "failed");
  assert.deepEqual([h.last("review.settle").outcome, h.last("review.settle").level], ["failed", "warn"]);
  assert.equal(h.last("review.complete").outcome, "sent", "the failure itself was still reported to the model");

  h.state.config = undefined;
  await h.stop("turn-1");
  assert.deepEqual([h.last("review.settle").outcome, h.last("review.settle").reason], ["unavailable", "read-failed"]);
  await h.stop("turn-1", undefined, "../unsafe");
  assert.deepEqual([h.last("review.complete").outcome, h.last("review.complete").reason], ["unavailable", "invalid"]);
  await h.coordinator.dispose();
  await h.stop("turn-1");
  assert.deepEqual([h.last("review.complete").outcome, h.last("review.complete").reason], ["unavailable", "shutdown"]);
  assert.doesNotMatch(JSON.stringify(h.events), /secret|unsafe/);
});

test("#1309: a review cut off mid-reviewer does not claim that none ran", async t => {
  const h = await setup(t, "claude");
  await h.prompt("turn-1");
  await h.edit();
  await h.verdict("hold");
  const hook = new AbortController();
  const dropped = h.stop("turn-1", hook.signal);
  await h.reviewerStarted();
  hook.abort();
  await dropped;
  const invoked = h.last("review.invoke");
  assert.equal(invoked.outcome, "cancelled");
  assert.deepEqual([invoked.count, invoked.omitted], [undefined, undefined]);
  assert.ok(invoked.durationMs! > 0);
  assert.deepEqual([h.last("review.settle").outcome, h.last("review.settle").reason], ["cancelled", "disconnected"]);
});

test("#1309: unavailable evidence is not logged as zero changed files", async t => {
  const h = await setup(t, "claude");
  const config = h.state.config!;
  h.state.config = { ...config, review: { ...config.review, evidence: { primaryToolOnly: false, snapshotFailureFallback: false } } };
  await h.prompt("turn-1");
  await h.edit();
  await rm(h.agentDir, { recursive: true });
  await h.stop("turn-1");
  const settled = h.last("review.settle");
  assert.deepEqual([settled.outcome, settled.reason, settled.count], ["unavailable", "capture", undefined]);
});

test("#1309: counts are logged only for facts the run established", async t => {
  const events: ObservedEvent[] = [];
  t.after(observeApplicationEvents(event => { events.push(event); }));
  const end = async (output: Parameters<NativeReviewTrace["runEnded"]>[0], background?: NativeReviewBackgroundState) => {
    events.length = 0;
    const trace = new NativeReviewTrace({ backend: "claude", rowId: ROW }, { backend: "claude", event: "Stop", sessionId: SESSION });
    trace.queue(undefined);
    trace.admit();
    if (background) await trace.observeBackground(Promise.resolve(background));
    trace.runEnded(output);
    trace.settle({ recorded: false, failed: false, superseded: false });
    assert.ok(!events.some(event => event.event === "review.invoke"));
    return events.filter(event => event.event === "review.settle").at(-1)!.count;
  };
  for (const error of ["artifact_publication_failed", "reviewer_launch_failed"]) {
    const gate = { reviewerId: "gate", verdict: "error" as const, summary: "", findings: [], error };
    assert.deepEqual(await end({ changed: true, changes: [], evidenceMethod: "tool-only", result: gate, reviewerResults: [gate] }),
      undefined, error);
  }
  const deferred = { changed: false, changes: [], noReviewReason: "background_deferred" as const };
  assert.equal(await end(deferred, { state: "running", count: 3 }), 3);
  assert.equal(await end(deferred, { state: "idle" }), undefined);
  assert.deepEqual(await end({ changed: false, changes: [], evidenceMethod: "snapshot", noReviewReason: "no_initial_changes" }),
    0, "a completed comparison may report a real zero");
});

test("#1309: a failed baseline capture is not reported as reviewed evidence", async t => {
  const h = await setup(t, "claude");
  await rm(h.agentDir, { recursive: true });
  await writeFile(h.agentDir, "not a directory");
  await h.prompt("turn-1");
  assert.deepEqual(h.of("review.capture").map(event => event.outcome), ["started", "failed"]);
  assert.equal(h.last("prompt.accept").outcome, "forwarded", "the provider was still released");
  await h.stop("turn-1");
  assert.deepEqual(h.of("review.compare"), []);
  assert.deepEqual(h.of("review.invoke"), []);
  assert.notEqual(h.last("review.settle").outcome, "passed");
});

test("#1309: Claude's in-turn queue and managed prompts are labelled without their text", async t => {
  const h = await setup(t, "claude");
  await h.prompt("turn-1", true);
  await h.prompt("turn-1", true, formatManagedPrompt(PROMPT));
  assert.deepEqual(h.of("prompt.submit").map(event => event.reason), ["user", "notice"]);
  const queued = h.of("prompt.queue");
  assert.deepEqual(queued.map(event => event.reason), ["steer"]);
  assert.deepEqual(h.of("prompt.start"), [], "Claude confirms no start at this boundary");
});

test("#1309: Codex start and steering need the relay's proof of the turn", async t => {
  const h = await setup(t, "codex");
  await h.prompt("turn-1", "provisional");
  assert.deepEqual(h.of("prompt.start"), []);
  h.coordinator.noteAcceptedUserSteer?.(SESSION, "turn-1");
  assert.deepEqual([step(h.last("prompt.accept")), h.last("prompt.accept").reason], ["prompt.accept accepted", "steer"]);
  await h.prompt("turn-2", { signal: new AbortController().signal, isLive: () => true });
  assert.deepEqual(h.of("prompt.start").map(event => [event.correlationId, event.outcome]), [[applicationId("turn-2"), "started"]]);
});

test("#1309: only the broker's receipt reports feedback as delivered", async t => {
  const recoveryDir = await realpath(await mkdtemp(join(tmpdir(), "prg-application-native-recovery-")));
  t.after(() => rm(recoveryDir, { recursive: true, force: true }));
  const h = await setup(t, "claude", { recovery: { agentDir: recoveryDir, verified: () => true } });
  await h.prompt("turn-1");
  await h.edit();
  const verdict = await h.stop("turn-1");
  assert.equal(verdict.action, "block", verdict.userMessage);
  assert.equal(h.last("review.complete").outcome, "sent");
  const settle = takeNativeReviewHandoff(verdict);
  assert.ok(settle);
  settle("handed-off");
  assert.deepEqual(h.of("review.complete").map(e => e.outcome), ["sent"]);
  assert.deepEqual([h.last("review.handoff").outcome, h.last("review.handoff").reason], ["delivered", "transport"]);
  assert.equal(h.last("review.handoff").executionId, h.last("review.complete").executionId);
});

test("#1309: the lane owner supplies the row that groups these events", () => {
  let rowId: string | undefined;
  const owner = createNativeReviewLaneOwner({
    settings: { env: {}, agentDir: "agent" }, admittedPiCommand: "pi",
    testHooks: {
      readSnapshot: () => ({ status: "available", config: { ...DEFAULT_CONFIG, enabled: true,
        review: { ...DEFAULT_CONFIG.review, primaryClaudeCodeEnabled: true } } }) as never,
      createCoordinator: deps => { rowId = deps.rowId; return {} as never; },
    },
  });
  owner.create({ rowId: ROW, backend: "claude", workspace: "workspace", checkpointAgentDir: "checkpoints" });
  assert.equal(rowId, ROW);
});
