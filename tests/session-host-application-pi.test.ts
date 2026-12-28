// #1309: Pi's prompt, question and primary-review timing evidence. The review
// legs drive the real extension entrypoint, checkpoints and reviewer process
// boundary with a fake host and a local fake reviewer (no provider).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createPromptTiming } from "../src/activation/prompt-timing";
import { reapAll } from "../src/background-shell";
import { createState } from "../src/state";
import { queueModelDelivery } from "../src/durable-delivery";
import { activate } from "../src/index";
import { setNativeEditorHost } from "../src/native-editor-bridge";
import { describeReviewOutput, observeReviewPhase } from "../src/review-observation";
import { applicationId, observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import { UserQuestionController } from "../src/user-question/controller";
import { createBridgeUi, fakeHost, fakeKeybindingsManager, type FakeBridgeEditor } from "./bridge-fakes";
import { indexTestConfig, testActivation, trigger, triggerResults, waitForFile } from "./entrypoint-harness";

const SESSION = "SECRET-session-id";
const FIRST = "SECRET first prompt /home/someone/key";
const SECOND = "SECRET second prompt";

function observe(t: TestContext): ObservedEvent[] {
  const events: ObservedEvent[] = [];
  t.after(observeApplicationEvents((event) => events.push(event)));
  return events;
}

const named = (events: ObservedEvent[], event: ObservedEvent["event"]) => events.filter((entry) => entry.event === event);
/** The one finished record of a phase, never its start. */
function finished(events: ObservedEvent[], event: ObservedEvent["event"], correlationId?: string): ObservedEvent {
  const found = named(events, event).filter((entry) => entry.outcome !== "started"
    && (correlationId === undefined || entry.correlationId === correlationId));
  assert.equal(found.length, 1, `one finished ${event}: ${JSON.stringify(found)}`);
  return found[0]!;
}

const KEYS = new Set(["event", "level", "observedAt", "backend", "outcome", "reason", "kind", "current", "conversationId",
  "correlationId", "parentId", "previousId", "executionId", "count", "durationMs", "waitMs"]);
function assertOperationalOnly(events: ObservedEvent[], ...secrets: string[]) {
  assert.ok(events.length > 0);
  for (const event of events) {
    for (const [key, value] of Object.entries(event)) {
      assert.ok(KEYS.has(key), `unexpected field ${key}`);
      if (/Id$/.test(key)) assert.match(String(value), /^[a-f0-9]{24}$/);
    }
  }
  const text = JSON.stringify(events);
  for (const secret of ["SECRET", ...secrets]) assert.ok(!text.includes(JSON.stringify(secret).slice(1, -1)), `leaked ${secret}`);
}

async function entrypoint(t: TestContext, options: { tui?: boolean; hold?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "prg-1309-pi-"));
  t.after(async () => { reapAll(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, "SECRET-file.ts"), "before\n", "utf8");
  const started = join(dir, "reviewer-started");
  const release = join(dir, "reviewer-release");
  if (!options.hold) await writeFile(release, "go", "utf8");
  const script = [
    "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
    `fs.writeFileSync(${JSON.stringify(started)},'1');`,
    `const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(release)}))return;clearInterval(timer);`,
    "process.stdout.write(JSON.stringify({verdict:'pass',summary:'SECRET summary',findings:[]}));},10);});",
  ].join("");
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    ...indexTestConfig,
    externalAgents: { "SECRET-reviewer": { adapter: "generic-cli", command: process.execPath, args: [],
      review: { args: ["-e", script], timeoutMs: 60_000 } } },
    review: { activeReviewers: [{ source: "external", id: "SECRET-reviewer" }] },
  }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = configPath;
  delete process.env.PI_REVIEW_GATE_DISABLED;

  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const sent: string[] = [];
  const editors: FakeBridgeEditor[] = [];
  const bridge = createBridgeUi({ keybindings: fakeKeybindingsManager(), drivers: [] });
  if (options.tui) {
    setNativeEditorHost(fakeHost(editors));
    t.after(() => setNativeEditorHost(undefined));
  }
  const ui = { ...(options.tui ? bridge.ui : {}), notify() {} };
  const pi = {
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => unknown }) { commands.set(name, spec.handler); },
    on(name: string, handler: (...args: unknown[]) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    notify() {}, ui,
    sendUserMessage(message: string) { sent.push(message); },
  };
  const ctx = { cwd: dir, ui, mode: options.tui ? "tui" : undefined, isIdle: () => true };
  const events = observe(t);
  await activate(pi, testActivation(SESSION));
  if (options.tui) await trigger(hooks, "session_start", { type: "session_start", reason: "startup" }, ctx);
  const input = (text: string, source: string) => triggerResults(hooks, "input", { cwd: dir, text, source }, ctx);
  const run = async (prompt: string) => {
    await trigger(hooks, "before_agent_start", { cwd: dir, prompt }, ctx);
    await trigger(hooks, "agent_start", { cwd: dir }, ctx);
    await trigger(hooks, "message_start", { message: { role: "user", content: [{ type: "text", text: prompt }] } }, ctx);
  };
  await input(FIRST, "interactive");
  await run(FIRST);
  await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "SECRET-file.ts") } }, ctx);
  await writeFile(join(dir, "SECRET-file.ts"), "after\n", "utf8");
  await trigger(hooks, "agent_end", { cwd: dir, ui }, ctx);
  const settling = trigger(hooks, "agent_settled", { cwd: dir, ui }, ctx);
  return { dir, events, hooks, commands, ctx, sent, editors, settling, input, run, reviewing: () => waitForFile(started),
    letReviewerFinish: () => writeFile(release, "go", "utf8") };
}

test("#1309 manual Pi reviews and reviewer questions use the same correlated phases without command text", async t => {
  const e = await entrypoint(t);
  await e.settling;
  for (const name of ["ask-reviewer", "ask-reviewer-interactive", "review-now"]) {
    if (name === "review-now") {
      await e.input(SECOND, "interactive");
      await e.run(SECOND);
      assert.equal(named(e.events, "prompt.start").at(-1)?.previousId, undefined);
      await writeFile(join(e.dir, "SECRET-file.ts"), "changed again\n");
    }
    e.events.length = 0;
    await e.commands.get(name)!("SECRET question", e.ctx);
    const complete = finished(e.events, "review.complete");
    assert.equal(complete.outcome, name === "ask-reviewer-interactive" ? "removed" : "succeeded", name);
    assert.equal(finished(e.events, "review.settle").outcome, "passed", name);
    assert.equal(finished(e.events, "review.settle").correlationId, complete.correlationId);
    assert.equal(finished(e.events, "review.invoke").correlationId, complete.correlationId);
    assertOperationalOnly(e.events, e.dir);
  }
});

test("#1309 manual Pi review distinguishes a user cancellation from an interrupted command", async t => {
  const e = await entrypoint(t);
  await e.settling;
  for (const reason of ["manual", "SECRET interruption"]) {
    e.events.length = 0;
    await e.commands.get("ask-reviewer")!("SECRET question", { ...e.ctx, signal: AbortSignal.abort(reason) });
    const complete = finished(e.events, "review.complete");
    assert.deepEqual([complete.outcome, complete.reason], reason === "manual" ? ["cancelled", "user"] : ["aborted", "interrupted"]);
    assertOperationalOnly(e.events, e.dir);
  }
});

test("#1309 a Pi turn's review phases share one operation and separate settlement from the next start", async (t) => {
  const e = await entrypoint(t);
  await e.settling;
  await e.input(SECOND, "interactive");
  await e.run(SECOND);

  const [first, second] = named(e.events, "prompt.start");
  assert.ok(first && second);
  const initial = named(e.events, "review.capture").find((entry) => entry.reason === "initial" && entry.outcome !== "started")!;
  assert.equal(initial.outcome, "succeeded");
  assert.equal(initial.parentId, first.correlationId, "the baseline capture names the prompt it delayed");
  assert.ok(first.durationMs! >= initial.durationMs!, "arming time includes that capture");

  const complete = finished(e.events, "review.complete");
  const review = complete.correlationId!;
  assert.equal(complete.outcome, "succeeded");
  assert.equal(complete.parentId, first.correlationId, "the review names the turn it settled");
  const capture = finished(e.events, "review.capture", review);
  assert.deepEqual([capture.outcome, capture.reason], ["succeeded", "settlement"]);
  const compare = finished(e.events, "review.compare", review);
  assert.equal(compare.outcome, "changed");
  assert.ok(compare.count! >= 1);
  const invoke = finished(e.events, "review.invoke", review);
  assert.equal(invoke.outcome, "passed");
  assert.equal(named(e.events, "review.invoke").find((entry) => entry.outcome === "started")?.executionId, invoke.executionId);
  const settle = finished(e.events, "review.settle", review);
  assert.equal(settle.outcome, "passed");
  assert.ok(settle.durationMs! >= invoke.durationMs!);
  assert.ok(complete.durationMs! >= settle.durationMs!);
  const order = [capture, compare, invoke, settle, complete, second].map((entry) => e.events.indexOf(entry));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "phases are recorded as they end, before the next start");

  // Submitted after the review let go, so the review did not delay it.
  assert.equal(second.previousId, review);
  assert.equal(second.reason, "next-turn");
  assert.deepEqual(e.events.filter((entry) => entry.correlationId === second.correlationId).map((entry) => entry.event),
    ["prompt.submit", "prompt.accept", "prompt.start"]);
  assert.ok(e.events.every((entry) => entry.backend === "pi" && entry.conversationId === applicationId(SESSION)));
  assertOperationalOnly(e.events, e.dir);
});

test("#1309 input held behind a review keeps one identity from submit through its delayed start", async (t) => {
  const e = await entrypoint(t, { hold: true });
  await e.reviewing();
  // RPC input is held without interrupting the reviewer.
  assert.deepEqual(await e.input(SECOND, "rpc"), [{ action: "handled" }]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await e.letReviewerFinish();
  await e.settling;
  assert.ok(e.sent.includes(SECOND));
  // Pi reports the release again as extension input before its run.
  await e.input(SECOND, "extension");
  await e.run(SECOND);

  const review = finished(e.events, "review.complete");
  const start = named(e.events, "prompt.start").at(-1)!;
  const own = e.events.filter((entry) => entry.correlationId === start.correlationId);
  assert.deepEqual(own.map((entry) => [entry.event, entry.outcome]), [
    ["prompt.submit", "received"], ["prompt.queue", "queued"], ["prompt.queue", "sent"],
    ["prompt.accept", "accepted"], ["prompt.start", "started"],
  ]);
  assert.equal(start.reason, "previous-review");
  assert.equal(start.previousId, review.correlationId);
  assert.ok(own[2]!.waitMs! >= 50, "the hold is measured");
  assert.ok(start.waitMs! >= own[2]!.waitMs!, "the start wait contains the hold");
  assertOperationalOnly(e.events, e.dir);
});

test("#1309 an editor submission during settlement is one prompt and records why the review ended", async (t) => {
  const e = await entrypoint(t, { hold: true, tui: true });
  await e.reviewing();
  e.editors.at(-1)!.onSubmit!(SECOND);
  await e.settling;
  await e.input(SECOND, "interactive");
  await e.run(SECOND);

  assert.equal(finished(e.events, "review.settle").outcome, "cancelled");
  const complete = finished(e.events, "review.complete");
  assert.deepEqual([complete.outcome, complete.reason], ["aborted", "user"]);
  const start = named(e.events, "prompt.start").at(-1)!;
  assert.equal(start.reason, "previous-review");
  assert.equal(start.previousId, complete.correlationId);
  const submit = e.events.filter((entry) => entry.event === "prompt.submit" && entry.correlationId === start.correlationId);
  assert.equal(submit.length, 1);
  assert.equal(named(e.events, "prompt.submit").length, 2, "Pi's deferred input is not a second submission");
  assert.ok(e.events.indexOf(submit[0]!) < e.events.indexOf(complete), "submitted before the settlement released Pi");
  assertOperationalOnly(e.events, e.dir);
});

test("#1309 prompt hooks that cannot be joined claim no wait", (t) => {
  const events = observe(t);
  const prompts = createPromptTiming(() => SESSION);
  prompts.submitted(FIRST, "user");
  prompts.submitted(SECOND, "user");
  prompts.accepted("SECRET text from another extension");
  prompts.runStarted();
  const unknown = events.at(-1)!;
  assert.equal(unknown.event, "prompt.start");
  assert.equal(unknown.waitMs, undefined);
  assert.ok(named(events, "prompt.submit").every((entry) => entry.correlationId !== unknown.correlationId));

  // The opening message belongs to that run; the next one joined it as steering.
  prompts.userMessage("SECRET text from another extension");
  prompts.userMessage(SECOND);
  const steer = events.at(-1)!;
  assert.deepEqual([steer.event, steer.reason], ["prompt.start", "steer"]);
  assert.equal(steer.correlationId, named(events, "prompt.submit")[1]!.correlationId);

  // A template expands after `input`, and an automatic retry is not a prompt.
  prompts.reset();
  prompts.submitted("/SECRET-template", "user");
  prompts.accepted("SECRET expanded template");
  prompts.runStarted();
  assert.equal(events.at(-1)!.correlationId, events.at(-3)!.correlationId);
  const count = events.length;
  prompts.runStarted();
  assert.equal(events.length, count);
  assertOperationalOnly(events);
});

test("#1309 a resubmitted prompt never inherits a discarded submission's identity or wait", async (t) => {
  const events = observe(t);
  const prompts = createPromptTiming(() => SESSION);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
  const resubmit = () => {
    prompts.submitted(FIRST, "user");
    const submit = events.at(-1)!;
    prompts.accepted(FIRST);
    prompts.runStarted();
    const start = events.at(-1)!;
    assert.deepEqual([start.event, start.reason, start.correlationId], ["prompt.start", "next-turn", submit.correlationId]);
    assert.ok(start.waitMs! < 50, "the discarded submission's time is excluded");
  };
  // Queued during a run, then discarded by Escape: Pi never reports it again.
  prompts.submitted(FIRST, "user");
  await pause();
  prompts.reviewCompleted(prompts.beginReview());
  resubmit();

  // An editor submission deferred by one settlement survives only that one.
  const deferring = prompts.beginReview();
  prompts.editorSubmitted(FIRST);
  const deferred = events.at(-1)!;
  prompts.reviewCompleted(deferring);
  await pause();
  prompts.reviewCompleted(prompts.beginReview());
  resubmit();
  assert.notEqual(events.at(-1)!.correlationId, deferred.correlationId);

  // A refused start does not make the next attempt ambiguous.
  prompts.submitted(FIRST, "user");
  prompts.accepted(FIRST);
  prompts.refused();
  await pause();
  resubmit();
  assertOperationalOnly(events);
});

test("#1309 identical live submissions are ambiguous and claim no wait", (t) => {
  const events = observe(t);
  const prompts = createPromptTiming(() => SESSION);
  prompts.submitted(FIRST, "user");
  prompts.submitted(FIRST, "user");
  prompts.accepted(FIRST);
  prompts.runStarted();
  const start = events.at(-1)!;
  assert.equal(start.event, "prompt.start");
  assert.equal(start.waitMs, undefined);
  assert.ok(named(events, "prompt.submit").every((entry) => entry.correlationId !== start.correlationId));
  assertOperationalOnly(events);
});

test("#1309 refused starts, dropped holds and failed releases keep their own outcomes", (t) => {
  const events = observe(t);
  const prompts = createPromptTiming(() => SESSION);
  const state = createState();
  const hold = (message: string) => {
    prompts.submitted(message, "user");
    const delivery = queueModelDelivery(state, { kind: "queued_user_input", channel: "follow_up", message });
    prompts.held(delivery);
    return delivery;
  };
  prompts.released(hold(FIRST), "cancelled");
  assert.deepEqual([events.at(-1)!.event, events.at(-1)!.outcome], ["prompt.queue", "cancelled"]);
  const retried = hold(SECOND);
  prompts.released(retried, "failed");
  assert.deepEqual([events.at(-1)!.outcome, events.at(-1)!.reason, events.at(-1)!.level], ["failed", "delivery-failed", "warn"]);
  prompts.released(retried, "sent");
  assert.equal(events.at(-1)!.correlationId, events.at(-2)!.correlationId, "a retry is the same submission");
  prompts.submitted(SECOND, "extension");
  prompts.accepted(SECOND);
  prompts.refused();
  assert.deepEqual([events.at(-1)!.event, events.at(-1)!.outcome, events.at(-1)!.level], ["prompt.start", "blocked", "error"]);
  assert.equal(named(events, "prompt.submit").length, 2);
  assertOperationalOnly(events);
});

test("#1309 every question ending is distinct, timed and free of its text", async (t) => {
  const events = observe(t);
  let send: () => Promise<void> = async () => {};
  const pi: { sendUserMessage?: () => Promise<void> } = { sendUserMessage: () => send() };
  const controller = new UserQuestionController({ pi, uiAvailable: () => true });
  const session = { getSessionId: () => SESSION };
  controller.beginSession(session);
  const ask = (mode: "async" | "sync") => {
    // Providers can reuse call IDs, so the call never identifies the question.
    const result = controller.register({ toolCallId: "SECRET-call", question: "SECRET question?", choices: ["SECRET yes"], mode }, session);
    assert.ok(result.ok);
    return { id: result.question.id, opened: events.at(-1)! };
  };
  const outcomes = (opened: ObservedEvent) => events.filter((entry) => entry.correlationId === opened.correlationId)
    .map((entry) => [entry.event, entry.outcome, entry.reason]);
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  const answered = ask("sync");
  const answer = controller.waitForAnswer(answered.id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.submitAnswer(answered.id, "SECRET yes");
  assert.equal((await answer).outcome, "answered");
  assert.deepEqual(outcomes(answered.opened), [["question.open", undefined, "question"], ["question.answer", "delivered", "answer"]]);
  assert.ok(events.at(-1)!.waitMs! >= 20, "the user's wait is measured from the open");

  const later = ask("async");
  controller.submitAnswer(later.id, "SECRET free text");
  await settled();
  assert.deepEqual(outcomes(later.opened).slice(1), [["question.answer", "accepted", "answer"], ["question.answer", "sent", "answer"]]);

  send = async () => { throw new Error("SECRET transport failure"); };
  const undelivered = ask("async");
  controller.submitAnswer(undelivered.id, "SECRET");
  await settled();
  assert.deepEqual(outcomes(undelivered.opened).at(-1), ["question.answer", "failed", "delivery-failed"]);

  const declined = ask("sync");
  const decline = controller.waitForAnswer(declined.id);
  controller.submitDecline(declined.id);
  assert.equal((await decline).outcome, "declined");
  assert.deepEqual(outcomes(declined.opened).slice(1), [["question.decline", "declined", "decline"]]);

  const interrupted = ask("sync");
  const abort = new AbortController();
  const wait = controller.waitForAnswer(interrupted.id, abort.signal);
  abort.abort();
  assert.equal((await wait).outcome, "interrupted");
  assert.deepEqual(outcomes(interrupted.opened).slice(1), [["question.answer", "aborted", "interrupted"]], "never a decline");

  const notice = controller.registerNotice({ toolCallId: "SECRET-call", title: "SECRET", body: "SECRET" }, session);
  assert.ok(notice.ok);
  const noticed = events.at(-1)!;
  assert.equal(noticed.kind, "attention");
  controller.closeNotice(notice.notice.id);
  assert.deepEqual(outcomes(noticed).slice(1), [["question.decline", "removed", "notice"]]);

  const abandoned = ask("async");
  controller.endSession();
  assert.deepEqual(outcomes(abandoned.opened).slice(1), [["question.answer", "cancelled", "shutdown"]]);
  assert.equal(new Set(named(events, "question.open").map((entry) => entry.correlationId)).size, 7);
  assert.ok(events.every((entry) => entry.conversationId === applicationId(SESSION)));
  assertOperationalOnly(events);
});

test("#1441 ordinary async answers and notice details preserve the host receiver", async () => {
  type Delivery = { message: string; options?: { deliverAs?: "steer" | "followUp" } };
  class ReceiverHost {
    readonly sent: Delivery[] = [];
    sendUserMessage(message: string, options?: Delivery["options"]): void {
      assert.ok(this instanceof ReceiverHost, "sendUserMessage lost its host receiver");
      this.sent.push({ message, options });
    }
  }

  const exercise = async (idle: boolean) => {
    const host = new ReceiverHost();
    const controller = new UserQuestionController({ pi: host, uiAvailable: () => true });
    const session = { id: idle ? "idle" : "busy" };
    controller.beginSession(session);
    const question = controller.register(
      { toolCallId: "question", question: "Question?", mode: "async" }, session,
    );
    assert.ok(question.ok);
    if (!question.ok) throw new Error("question registration failed");
    assert.deepEqual(controller.submitAnswer(question.question.id, "answer", { isIdle: () => idle }), {
      status: "delivered", empty: true,
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    const notice = controller.registerNotice(
      { toolCallId: "notice", title: "Notice", body: "Body" }, session,
    );
    assert.ok(notice.ok);
    if (!notice.ok) throw new Error("notice registration failed");
    const noticeDelivered = await controller.requestNoticeDetails(
      notice.notice.id, { isIdle: () => idle }, notice.notice,
    );
    return { host, noticeDelivered };
  };

  const idle = await exercise(true);
  const busy = await exercise(false);
  const answer = 'Answer to pending question "Question?": answer';
  const details = 'More details requested for "Notice":\n\nBody\n\nPlease elaborate on these details in your normal conversation reply.';
  assert.deepEqual(
    {
      idle: { noticeDelivered: idle.noticeDelivered, sent: idle.host.sent },
      busy: { noticeDelivered: busy.noticeDelivered, sent: busy.host.sent },
    },
    {
      idle: { noticeDelivered: true, sent: [
        { message: answer, options: undefined },
        { message: details, options: undefined },
      ] },
      busy: { noticeDelivered: true, sent: [
        { message: answer, options: { deliverAs: "steer" } },
        { message: details, options: { deliverAs: "steer" } },
      ] },
    },
  );
});

test("#1309 a review phase records failures without their text and nothing without an owner", async (t) => {
  const events = observe(t);
  const failure = new Error("SECRET /home/someone/path");
  const phase = (observation?: Parameters<typeof observeReviewPhase>[0]["observation"], signal?: AbortSignal) => observeReviewPhase({
    observation, event: "review.capture", reason: "settlement", signal, describe: () => ({ outcome: "succeeded" }),
  }, async () => { throw failure; });
  await assert.rejects(phase(), failure);
  assert.equal(events.length, 0, "an unowned shared review is never recorded");
  const observation = { backend: "pi", conversationId: SESSION, correlationId: "SECRET-review" } as const;
  await assert.rejects(phase(observation), failure);
  assert.deepEqual(events.map((entry) => [entry.outcome, entry.level]), [["started", "debug"], ["failed", "error"]]);
  await assert.rejects(phase(observation, AbortSignal.abort()), failure);
  assert.equal(events.at(-1)!.outcome, "cancelled");
  assertOperationalOnly(events);

  // An answer that arrived before a cancellation keeps its verdict.
  const result = { reviewerId: "gate", verdict: "needs_changes" as const, summary: "", findings: [] };
  assert.equal(describeReviewOutput({ changed: true, changes: [], result }, AbortSignal.abort()).outcome, "blocked");
  const failed = { ...result, verdict: "error" as const, error: "reviewer_launch_failed" };
  assert.deepEqual(describeReviewOutput({ changes: [], result: failed }, AbortSignal.abort()),
    { outcome: "failed", level: "error", reason: "launch" });
  assert.deepEqual(describeReviewOutput({ changed: true, changes: [], noReviewReason: "snapshot_evidence_unavailable" }, undefined),
    { outcome: "unavailable", reason: "capture", level: "warn" });
});
