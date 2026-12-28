// Extension entrypoint review-lifecycle suites: cap status and correction
// turns, review pause/steering, cancellation paths (terminal input, /new,
// /review-cancel), review window checkpointing and continuation, reviewer
// session semantics, transmission disclosure, and operating-mode settings.
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activate } from "../src/index";
import { terminateProcessTree } from "../src/adapters/process";
import { reapAll } from "../src/background-shell";
import { SessionStateStore } from "../src/session-state";
import { normalizeConfig } from "../src/config";
import { recordToolCallEvidence, recordToolResultEvidence } from "../src/evidence";
import { capturePrimaryOperationBoundary, retainPrimaryToolAfter, settlePrimaryOperationBoundary } from "../src/review-evidence";
import { runReview } from "../src/review";
import { beginAgentRun, buildRequestContext, getCorrectionAttemptCount } from "../src/state";
import { agentCatalog } from "./helpers";
import {
  createSessionRuntime,
  countingPassReviewer,
  countingPassReviewerWithPromptDump,
  extractBundleDir,
  indexTestConfig,
  reviewToolRegistry,
  stableJsonForTest,
  trigger,
  triggerAgentEnd,
  triggerResults,
  waitForCondition,
  waitForFile,
  testActivation,
  testAgentDir,
} from "./entrypoint-harness";

// Fixture-local settlement proof for the Escape-cancellation case. This is
// synthetic test bookkeeping, not native process coverage: one captured
// reviewer child may authorize fixture removal only after its own passive exit
// and close observations report the same positive terminal state that matches
// the child's own exitCode/signalCode. A missing capture, an unobserved child,
// and non-positive or inconsistent close evidence all remain unknown.
type ReviewerTerminalState = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type ReviewerChildTerminalState = Pick<ChildProcess, "exitCode" | "signalCode">;

type OwnedReviewer<Child extends ReviewerChildTerminalState = ReviewerChildTerminalState> = {
  child: Child;
  exit?: ReviewerTerminalState;
  close?: ReviewerTerminalState;
};

function hasPositiveReviewerSettlement(record: OwnedReviewer | undefined): boolean {
  // A missing capture is unknown ownership and settlement, never permission to
  // delete the fixture root.
  if (record === undefined) return false;
  const { exit, close } = record;
  if (exit === undefined || close === undefined) return false;
  if (close.code === null && close.signal === null) return false;
  if (close.code !== record.child.exitCode || close.signal !== record.child.signalCode) return false;
  return exit.code === close.code && exit.signal === close.signal;
}

test("ordinary prompt in an initialized empty Git repository reaches normal review settlement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-unborn-review-"));
  const configPath = join(tmpdir(), `pi-review-gate-unborn-config-${process.pid}-${Date.now()}.json`);
  const invocationPath = join(tmpdir(), `pi-review-gate-unborn-invocations-${process.pid}-${Date.now()}.txt`);
  const promptPath = join(tmpdir(), `pi-review-gate-unborn-prompt-${process.pid}-${Date.now()}.txt`);
  let session: ReturnType<typeof createSessionRuntime> | undefined;
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const headBefore = await readFile(join(dir, ".git", "HEAD"));
    const branchRefsBefore = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: dir, encoding: "utf8" });
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      externalAgents: {
        "unborn-pass": countingPassReviewerWithPromptDump("unborn-pass", invocationPath, promptPath),
      },
      review: { activeReviewers: [{ source: "external", id: "unborn-pass" }] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    session = createSessionRuntime("unborn-review-session", join(dir, "session.jsonl"), dir);
    await activate(session.pi, testActivation());
    await trigger(session.hooks, "session_start", { type: "session_start", reason: "startup" }, session.ctx);
    await trigger(session.hooks, "input", { cwd: dir, text: "create the first file", source: "user" }, session.ctx);
    await trigger(session.hooks, "before_agent_start", { cwd: dir }, session.ctx);
    await trigger(session.hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "first.txt") } }, session.ctx);
    await writeFile(join(dir, "first.txt"), "review this new file\n", "utf8");
    await triggerAgentEnd(session.hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "created the first file" }],
    });

    assert.equal(await readFile(invocationPath, "utf8"), "1", "the ordinary reviewer ran exactly once");
    assert.match(await readFile(promptPath, "utf8"), /\+review this new file/);
    assert.match(session.notices.join("\n"), /review gate: passed/);
    assert.deepEqual(await readFile(join(dir, ".git", "HEAD")), headBefore, "arming and review do not create the user's first commit");
    assert.equal(execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: dir, encoding: "utf8" }), branchRefsBefore);
  } finally {
    if (session) await trigger(session.hooks, "session_shutdown", { type: "session_shutdown", reason: "test" }, session.ctx);
    await rm(dir, { recursive: true, force: true });
    await rm(configPath, { force: true });
    await rm(invocationPath, { force: true });
    await rm(promptPath, { force: true });
  }
});

test("cap status is concise while reviewer results are delivered once in the transmission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-cap-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 0,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'missing guard',recommendation:'add the guard'}]})))",
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: string[] = [];
    const statuses: Array<[string, string | undefined]> = [];
    const pi = {
      ui: {
        setStatus(key: string, text: string | undefined) {
          statuses.push([key, text]);
        },
      },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string) {
        followUps.push(message);
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });

    const noticeText = notices.join("\n\n");
    assert.match(noticeText, /automatic correction cap reached/);
    assert.ok(statuses.some(([, text]) => text?.includes("reviewing changes")));
    assert.deepEqual(statuses.at(-1), ["review-gate", undefined]);
    assert.match(noticeText, /Reviewer feedback is queued for the implementing model/);
    assert.match(noticeText, /Prompt again or use \/review-continue to authorize/);
    assert.doesNotMatch(noticeText, /missing guard/);
    assert.equal(followUps.length, 1);
    assert.match(followUps[0] ?? "", /missing guard/);
    assert.match(followUps[0] ?? "", /add the guard/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("review pause collects separate exchanges and defers reviewer execution until unpaused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-paused-"));
  const invocationMarker = join(dir, "reviewer-invoked.txt");

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 1,
retainBundles: "always",
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(invocationMarker)},'invoked');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'reviewed accumulated paused work',findings:[]})))`,
    ],
      timeoutMs: 15000,
    }
    }
    },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const followUps: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string) {
        followUps.push(message);
      },
    };

    await activate(pi, testActivation());
    await commands.get("review-pause")?.("", pi);

    await trigger(hooks, "input", { cwd: dir, text: "first paused change", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await writeFile(join(dir, "index.ts"), "paused one\n", "utf8");
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update paused-tool-one" } });
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "completed first paused change" }],
    });

    await trigger(hooks, "input", { cwd: dir, text: "second paused change", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await writeFile(join(dir, "index.ts"), "paused two\n", "utf8");
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update paused-tool-two" } });
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "completed second paused change" }],
    });

    await assert.rejects(access(invocationMarker), /ENOENT/);
    assert.equal(followUps.length, 0);

    await commands.get("review-unpause")?.("", pi);
    await trigger(hooks, "input", { cwd: dir, text: "review the accumulated work", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "ready for accumulated review" }],
    });

    assert.equal(await readFile(invocationMarker, "utf8"), "invoked");
    assert.equal(followUps.length, 1);
    assert.match(followUps[0] ?? "", /reviewed accumulated paused work/);
    const bundleDir = extractBundleDir(followUps[0] ?? "", 1);
    assert.match(await readFile(join(bundleDir, "exchanges", "0001", "tool-events.json"), "utf8"), /paused-tool-one/);
    assert.match(await readFile(join(bundleDir, "exchanges", "0002", "tool-events.json"), "utf8"), /paused-tool-two/);
    assert.match(await readFile(join(bundleDir, "exchanges", "0001", "assistant-summary.md"), "utf8"), /first paused change/);
    assert.match(await readFile(join(bundleDir, "exchanges", "0002", "assistant-summary.md"), "utf8"), /second paused change/);
    assert.match(notices.join("\n"), /reviews unpaused/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-interactive input during review is held until reviewer feedback is queued", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-steer-during-review-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(JSON.stringify(",
          "{verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'missing guard',recommendation:'add the guard'}]}",
          ")),50));",
        ].join(""),
      ],
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify() {},
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    // Automatic finalization starts at agent_settled, so steer the input in
    // between the two hooks to land it inside the active review window.
    await trigger(hooks, "agent_end", { cwd: dir });
    const reviewPromise = trigger(hooks, "agent_settled", { cwd: dir });
    // #1220: RPC input is not confirmed user direction, so it neither prevents
    // nor interrupts the review; it keeps the ordered hold-and-release.
    const inputResults = await triggerResults(hooks, "input", { cwd: dir, text: "also keep the API name stable", source: "rpc" });
    await reviewPromise;

    assert.deepEqual(inputResults, [{ action: "handled" }]);
    assert.equal(followUps.length, 2);
    assert.match(followUps[0]?.message ?? "", /Review found blocking issues/);
    assert.match(followUps[0]?.message ?? "", /missing guard/);
    assert.equal(followUps[1]?.message, "also keep the API name stable");
    // The review notification steered; the held user input keeps its
    // follow-up release.
    assert.deepEqual(followUps.map((item) => item.options), [{ deliverAs: "steer" }, { deliverAs: "followUp" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent end skips reviewer when primary turn signal is already aborted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-aborted-before-review-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const markerPath = join(dir, "review-started.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'started');`,
        "process.stdin.resume();",
        "let input='';",
        "process.stdin.on('data',chunk=>input+=chunk);",
        "process.stdin.on('end',()=>{",
        "const ok=input.includes('Initial user request:')",
        "&& input.includes('change index')",
        "&& input.includes('redirect to finish safely')",
        "&& input.includes('-before')",
        "&& input.includes('+after redirected');",
        "process.stdout.write(JSON.stringify(ok",
        "?{verdict:'pass',summary:'kept interrupted context',findings:[]}",
        ":{verdict:'needs_changes',summary:'lost interrupted context',findings:[{severity:'blocking',file:'session',line:null,issue:'missing aborted run context',recommendation:'preserve baseline and request history across abort'}]}));",
        "});",
      ].join(""),
      ],
        timeoutMs: 15000,
      }
      }
      },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    const controller = new AbortController();
    controller.abort();
    await triggerAgentEnd(hooks, { cwd: dir, signal: controller.signal });

    await assert.rejects(access(markerPath), /ENOENT/);
    assert.doesNotMatch(notices.join("\n"), /reviewing changes/);

    await trigger(hooks, "input", { cwd: dir, text: "redirect to finish safely", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after redirected\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });

    await access(markerPath);
    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /lost interrupted context/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("completed turns never invoke terminal browser cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-browser-settlement-failure-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify(indexTestConfig), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    let cleanupCalls = 0;
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) { notices.push(message); },
    };
    await activate(pi, {
      webTools: {
        register() {},
        sync() { return Promise.resolve({ entries: [] }); },
        async applySavedSettings() { return null; },
        async cleanup() {
          cleanupCalls += 1;
          throw new Error("terminal cleanup must not run at turn settlement");
        },
      },
    });

    // Bare task completion keeps browser ownership across multiple turns.
    await trigger(hooks, "agent_settled", { cwd: dir });
    await trigger(hooks, "agent_settled", { cwd: dir });
    assert.equal(cleanupCalls, 0);
    assert.doesNotMatch(notices.join("\n"), /quiescence|teardown/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/new shutdown silently aborts review work before its context becomes stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-new-session-abort-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const markerPath = join(dir, "review-started.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(markerPath)},'started');`,
        "setInterval(()=>{},1000);",
      ].join(""),
      ],
        timeoutMs: 300000,
      }
      }
      },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const terminalHandlers: Array<(input: unknown) => unknown> = [];
    const ui = {
      notify(message: string) {
        notices.push(message);
      },
      onTerminalInput(handler: (input: unknown) => unknown) {
        terminalHandlers.push(handler);
        return () => {
          const index = terminalHandlers.indexOf(handler);
          if (index >= 0) {
            terminalHandlers.splice(index, 1);
          }
        };
      },
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
    };
    const controller = new AbortController();
    let contextActive = true;
    const ctx = {
      cwd: dir,
      signal: controller.signal,
      get ui() {
        if (!contextActive) {
          throw new Error("test context is stale after /new");
        }
        return ui;
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    await trigger(hooks, "agent_end", ctx);
    const reviewPromise = trigger(hooks, "agent_settled", ctx);
    await waitForFile(markerPath);
    assert.equal(terminalHandlers.length, 1);

    controller.abort();
    const shutdownPromise = trigger(hooks, "session_shutdown", { reason: "new" }, ctx);
    contextActive = false;

    await shutdownPromise;
    await reviewPromise;

    assert.equal(terminalHandlers.length, 0);
    assert.doesNotMatch(notices.join("\n"), /review gate: review cancelled/);
    assert.doesNotMatch(notices.join("\n"), /reviewer failed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session_shutdown runs review cleanup before the #84 diagnostic reset", async () => {
  // Regression for the #84 integration ordering: the stream-failure
  // diagnostic bridge (message_end/context/tool_execution_start/agent_end/
  // session_start/session_tree/session_shutdown) must be registered after the
  // critical review lifecycle hooks, so the review session_shutdown handler
  // is dispatched first. The behavioral /new test above already proves the
  // observable contract; this test pins the registration-order invariant on
  // both the review machinery and the newly expected reporting hooks.
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-shutdown-order-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify(indexTestConfig), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const registrationSequence = new Map<(...args: unknown[]) => unknown, number>();
    let registrationCounter = 0;
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        registrationSequence.set(handler, registrationCounter);
        registrationCounter += 1;
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify() {},
    };
    await activate(pi, testActivation());

    // The #84 reporting hooks must be registered by real activation.
    for (const name of ["message_end", "context", "tool_execution_start", "agent_end", "session_start", "session_tree", "session_shutdown"]) {
      assert.ok((hooks.get(name) ?? []).length > 0, `stream-failure reporting must register ${name}`);
    }
    const sequence = (handler: (...args: unknown[]) => unknown): number => {
      const value = registrationSequence.get(handler);
      assert.ok(value !== undefined, "handler must have been registered through pi.on");
      return value;
    };
    const shutdownHandlers = hooks.get("session_shutdown")!;
    const sessionStartHandlers = hooks.get("session_start")!;
    // The minimal host has the review lifecycle and #84 bridge on both
    // session hooks. Anchor the bridge to its exclusive session_tree
    // registration, then identify the review hooks by exclusion rather than
    // relying on handler-array positions.
    // Identify the #84 bridge by its exclusive anchor: its session_tree
    // registration is immediately followed by its session_shutdown reset. The
    // tool-protection coordinator has a similar pair later in the manifest, so
    // choose the earliest matching pair (the bridge) rather than the last
    // session_tree handler.
    const sessionTree = (hooks.get("session_tree") ?? []).find((handler) =>
      shutdownHandlers.some((candidate) => sequence(candidate) === sequence(handler) + 1));
    assert.ok(sessionTree, "the #84 bridge must register session_tree");
    const diagnosticShutdown = shutdownHandlers.find((handler) => sequence(handler) === sequence(sessionTree!) + 1);
    const diagnosticSessionStart = sessionStartHandlers.find((handler) => sequence(handler) === sequence(sessionTree!) - 1);
    assert.ok(diagnosticShutdown, "the bridge's shutdown reset must follow its session_tree registration");
    assert.ok(diagnosticSessionStart, "the bridge's session_start rebuild must precede its session_tree registration");
    // The tool-protection coordinator also owns a bounded current-session
    // state reset and an evidence seed; both are registered after the review
    // lifecycle and #84 bridge so they can never run ahead of review cleanup.
    assert.equal(shutdownHandlers.length, 3, "review shutdown + diagnostic reset + tool-protection reset");
    assert.equal(sessionStartHandlers.length, 3, "review session_start + diagnostic rebuild + tool-protection seed");
    const reviewShutdown = shutdownHandlers.find((handler) => handler !== diagnosticShutdown);
    const mainSessionStart = sessionStartHandlers.find((handler) => handler !== diagnosticSessionStart);
    assert.ok(reviewShutdown, "the review shutdown handler must remain distinct from the diagnostic reset");
    assert.ok(mainSessionStart, "the review session_start handler must remain distinct from the diagnostic rebuild");
    assert.ok(sequence(reviewShutdown!) < sequence(mainSessionStart!), "review shutdown must be registered before the main session_start lifecycle hook");
    assert.ok(sequence(mainSessionStart!) < sequence(diagnosticShutdown!), "diagnostic bridge must register after the critical lifecycle hooks");
    assert.ok(sequence(reviewShutdown!) < sequence(diagnosticShutdown!), "review cleanup must be dispatched before the diagnostic shutdown reset");
    assert.ok(sequence(diagnosticSessionStart!) < sequence(diagnosticShutdown!), "diagnostic bridge registers its own hooks before its shutdown reset");
    const protectionShutdown = shutdownHandlers.find((handler) => handler !== reviewShutdown && handler !== diagnosticShutdown);
    assert.ok(protectionShutdown, "the tool-protection reset must have its own shutdown handler");
    assert.ok(sequence(diagnosticShutdown!) < sequence(protectionShutdown!), "the tool-protection reset registers after the #84 bridge");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("escape terminal input aborts an active reviewer process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-escape-review-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const markerPath = join(dir, "review-started.txt");
    const invocationPath = join(dir, "review-invocations.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const markerPath=${JSON.stringify(markerPath)};`,
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "fs.writeFileSync(markerPath,'started');",
          "if(count===0){setInterval(()=>{},1000);}",
          "else {",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "const ok=input.includes('Initial user request:')",
          "&& input.includes('change index')",
          "&& input.includes('redirect after cancelling review')",
          "&& input.includes('-before')",
          "&& input.includes('+after redirected');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'kept cancelled review context',findings:[]}",
          ":{verdict:'needs_changes',summary:'lost cancelled review context',findings:[{severity:'blocking',file:'session',line:null,issue:'missing cancelled review context',recommendation:'preserve baseline and request history across review cancellation'}]}));",
          "});",
          "}",
        ].join(""),
        ],
          timeoutMs: 300000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const terminalHandlers: Array<(input: unknown) => unknown> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        onTerminalInput(handler: (input: unknown) => unknown) {
          terminalHandlers.push(handler);
          return () => {
            const index = terminalHandlers.indexOf(handler);
            if (index >= 0) {
              terminalHandlers.splice(index, 1);
            }
          };
        },
      },
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    await trigger(hooks, "agent_end", { cwd: dir, ui: pi.ui });
    const reviewPromise = trigger(hooks, "agent_settled", { cwd: dir, ui: pi.ui });
    await waitForFile(markerPath);

    assert.equal(terminalHandlers.length, 1);
    assert.deepEqual(
      // #1220: confirmed user input would interrupt instead; RPC input stays
      // held so this test still covers the explicit-cancellation drop.
      await triggerResults(hooks, "input", { cwd: dir, text: "do not continue with this", source: "rpc" }),
      [{ action: "handled" }],
    );
    assert.deepEqual(terminalHandlers[0]?.("\x1b"), { action: "handled", consume: true });
    await reviewPromise;

    assert.match(notices.join("\n"), /review gate: review cancelled/);
    assert.doesNotMatch(notices.join("\n"), /reviewer failed/);
    assert.equal(followUps.length, 0);
    assert.equal(terminalHandlers.length, 0);
    // The mid-review guidance was deliberately dropped with the cancellation:
    // one bounded count-only notice, no input content, no follow-up delivery.
    assert.equal(
      notices.filter((notice) => notice.includes("were dropped when the review was cancelled")).length,
      1,
    );
    assert.match(
      notices.join("\n"),
      /review gate: 1 queued user input\(s\) were dropped when the review was cancelled and will not be sent automatically; resend them if still needed/,
    );
    assert.doesNotMatch(notices.join("\n"), /do not continue with this/);

    await trigger(hooks, "input", { cwd: dir, text: "redirect after cancelling review", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after redirected\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir, ui: pi.ui });

    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /lost cancelled review context/);
    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /Review pass 2 transmission/);
    assert.match(followUps[0]?.message ?? "", /Gate verdict: pass/);
    const bundleDir = extractBundleDir(followUps[0]?.message ?? "", 2);
    assert.match(
      await readFile(join(bundleDir, "reviews", "0001", "CANCELED.md"), "utf8"),
      /A review would have been run here but was canceled by the user\./,
    );
    await assert.rejects(access(join(bundleDir, "reviews", "0001", "reviewers", "fake", "parsed-result.json")), /ENOENT/);
    assert.equal(terminalHandlers.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("kitty CSI-u escape aborts an active reviewer process; release and modified escape do not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-escape-csi-u-"));
  let reviewerProcess: OwnedReviewer<ChildProcess> | undefined;
  type ReviewerProcessRecord = NonNullable<typeof reviewerProcess>;
  let restoreSpawn: (() => void) | undefined;

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const pidPath = join(dir, "reviewer-pid.txt");
    const invocationPath = join(dir, "review-invocations.txt");
    const configPath = join(dir, "review-gate.json");
    // One canonical script string configures the reviewer and recognizes its
    // exact argv. Raw path substrings are not stable here because
    // JSON.stringify escapes native path separators in the script source.
    const reviewerScript = [
      "const fs=require('node:fs');",
      `const pidPath=${JSON.stringify(pidPath)};`,
      `const invocationPath=${JSON.stringify(invocationPath)};`,
      "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
      "fs.writeFileSync(invocationPath,String(count+1));",
      "fs.writeFileSync(pidPath,String(process.pid));",
      "if(count===0){setInterval(()=>{},1000);}",
      "else {",
      "process.stdin.resume();",
      "let input='';",
      "process.stdin.on('data',chunk=>input+=chunk);",
      "process.stdin.on('end',()=>{",
      "const ok=input.includes('Initial user request:')",
      "&& input.includes('change index')",
      "&& input.includes('redirect after cancelling review')",
      "&& input.includes('-before')",
      "&& input.includes('+after redirected');",
      "process.stdout.write(JSON.stringify(ok",
      "?{verdict:'pass',summary:'kept cancelled review context',findings:[]}",
      ":{verdict:'needs_changes',summary:'lost cancelled review context',findings:[{severity:'blocking',file:'session',line:null,issue:'missing cancelled review context',recommendation:'preserve baseline and request history across review cancellation'}]}));",
      "});",
      "}",
    ].join("");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", reviewerScript],
          timeoutMs: 300000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: string[] = [];
    const terminalHandlers: Array<(input: unknown) => unknown> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      sendUserMessage(message: string) {
        followUps.push(message);
      },
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        onTerminalInput(handler: (input: unknown) => unknown) {
          terminalHandlers.push(handler);
          return () => {
            const index = terminalHandlers.indexOf(handler);
            if (index >= 0) terminalHandlers.splice(index, 1);
          };
        },
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");

    // The PID file alone is only a number: an empty/partial read becomes 0
    // (which addresses the caller's process group), and a numeric PID may be
    // reused by an unrelated process after the owned child closed. Bind this
    // case to the exact ChildProcess the fixture spawns instead.
    type Spawn = typeof import("node:child_process").spawn;
    const childProcessModule = require("node:child_process") as { spawn: Spawn };
    const originalSpawn = childProcessModule.spawn;
    childProcessModule.spawn = ((...spawnArgs: Parameters<Spawn>) => {
      const child = originalSpawn(...spawnArgs);
      const [command, args] = spawnArgs;
      if (
        reviewerProcess === undefined
        && command === process.execPath
        && Array.isArray(args)
        && args.length === 2
        && args[0] === "-e"
        && args[1] === reviewerScript
      ) {
        const record: ReviewerProcessRecord = { child };
        reviewerProcess = record;
        // Attach passively at spawn time, before the caller can lose an early
        // event. Later resumption spawns and unmatched spawns pass through.
        child.once("exit", (code, signal) => {
          record.exit = { code, signal };
        });
        child.once("close", (code, signal) => {
          record.close = { code, signal };
        });
      }
      return child;
    }) as Spawn;
    restoreSpawn = () => {
      childProcessModule.spawn = originalSpawn;
    };

    await trigger(hooks, "agent_end", { cwd: dir, ui: pi.ui });
    const reviewPromise = trigger(hooks, "agent_settled", { cwd: dir, ui: pi.ui });
    await waitForCondition(() => {
      const reviewerPid = reviewerProcess?.child.pid;
      if (reviewerPid === undefined) return false;
      try {
        const published = readFileSync(pidPath, "utf8");
        return /^[1-9][0-9]*$/.test(published) && Number(published) === reviewerPid;
      } catch {
        return false;
      }
    });

    assert.equal(terminalHandlers.length, 1);
    const reviewer = reviewerProcess;
    assert.ok(reviewer, "the fixture reviewer spawn must be captured");
    const reviewerPid = reviewer.child.pid;
    assert.ok(
      typeof reviewerPid === "number" && Number.isSafeInteger(reviewerPid) && reviewerPid > 0,
      "the captured reviewer child must have a positive integer pid",
    );
    const assertReviewerChildLive = (when: string) => {
      assert.equal(reviewer.child.exitCode, null, `${when}: the exact reviewer child must not have exited`);
      assert.equal(reviewer.child.signalCode, null, `${when}: the exact reviewer child must not have been signaled`);
      assert.equal(reviewer.exit, undefined, `${when}: no reviewer child exit may have been observed`);
      assert.equal(reviewer.close, undefined, `${when}: no reviewer child close may have been observed`);
    };
    assertReviewerChildLive("before cancellation");

    // Key-release and modified Escape sequences must not cancel the review.
    assert.deepEqual(terminalHandlers[0]?.("\x1b[27;1:3u"), undefined);
    assert.deepEqual(terminalHandlers[0]?.("\x1b[27;5u"), undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assertReviewerChildLive("after release/modified escape");
    assert.doesNotMatch(notices.join("\n"), /review cancelled/);

    // Unmodified Escape in Kitty CSI-u form must cancel it.
    assert.deepEqual(terminalHandlers[0]?.("\x1b[27u"), { action: "handled", consume: true });
    // Let the asynchronous acknowledgement notice land before asserting order.
    await new Promise((resolve) => setImmediate(resolve));
    // Immediate acknowledgement must not claim reviewer quiescence; the
    // completion notice appears only after runReview returned and children died.
    assert.match(notices.join("\n"), /review gate: cancelling the automatic review; waiting for reviewer processes to stop/);
    assert.doesNotMatch(notices.join("\n"), /reviewer processes stopped/);
    await reviewPromise;

    await waitForCondition(() => hasPositiveReviewerSettlement(reviewer));
    const closeEvent = reviewer.close;
    assert.ok(closeEvent, "the exact reviewer child must report close");
    assert.ok(
      closeEvent.code !== null || closeEvent.signal !== null,
      "the reviewer child close must report terminal exit or signal evidence",
    );
    assert.equal(closeEvent.code, reviewer.child.exitCode, "close code must match the exact reviewer child");
    assert.equal(closeEvent.signal, reviewer.child.signalCode, "close signal must match the exact reviewer child");
    assert.ok(reviewer.exit, "the exact reviewer child must report exit before close");
    assert.deepEqual(reviewer.exit, closeEvent, "exit and close must report the same terminal state");
    assert.match(notices.join("\n"), /review gate: review cancelled; reviewer processes stopped/);
    assert.equal(terminalHandlers.length, 0);
    // No input was queued during the review, so no dropped-input notice may
    // claim a drop.
    assert.doesNotMatch(notices.join("\n"), /were dropped when the review was cancelled/);
    assert.doesNotMatch(notices.join("\n"), /will not be sent automatically/);

    // The aborted invocation leaves the user-canceled tombstone artifact.
    await trigger(hooks, "input", { cwd: dir, text: "redirect after cancelling review", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after redirected\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir, ui: pi.ui });

    assert.match(notices.join("\n"), /review gate: passed/);
    const bundleDir = extractBundleDir(followUps[0] ?? "", 2);
    assert.match(
      await readFile(join(bundleDir, "reviews", "0001", "CANCELED.md"), "utf8"),
      /A review would have been run here but was canceled by the user\./,
    );
    assert.equal(terminalHandlers.length, 0);
  } finally {
    restoreSpawn?.();
    reapAll();
    // If an assertion failed while our exact fixture child was still live,
    // stop only that owned child through the product's owned-process seam and
    // give its already-attached observers the existing bounded window to prove
    // positive settlement. A missing capture, an unobserved child, or unknown
    // settlement preserves the fixture instead of guessing, because an
    // unobserved child may still be live.
    const ownedReviewer = reviewerProcess;
    if (ownedReviewer !== undefined && !hasPositiveReviewerSettlement(ownedReviewer)) {
      // Signal only while the exact child is still live. An exited child whose
      // close is still pending must never be identified again by numeric PID or
      // process group; only its already-attached observers may settle it.
      const reviewerChildStillLive = ownedReviewer.exit === undefined
        && ownedReviewer.close === undefined
        && ownedReviewer.child.exitCode === null
        && ownedReviewer.child.signalCode === null;
      if (reviewerChildStillLive) {
        terminateProcessTree(ownedReviewer.child, "SIGTERM");
      }
      try {
        await waitForCondition(() => hasPositiveReviewerSettlement(ownedReviewer));
      } catch {
        // Unknown settlement: preserve the fixture for inspection.
      }
    }
    if (hasPositiveReviewerSettlement(ownedReviewer)) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("synthetic reviewer settlement proof fails closed on unknown or non-positive close evidence", () => {
  // Synthetic control records only: this test never spawns, signals, or
  // observes a real process. It proves the cleanup gate's decision rules, not
  // native child-process behavior.
  const terminal = (code: number | null, signal: NodeJS.Signals | null): ReviewerTerminalState => ({ code, signal });
  const childState = (
    exitCode: number | null,
    signalCode: NodeJS.Signals | null,
  ): ReviewerChildTerminalState => ({ exitCode, signalCode });
  const reviewer = (
    child: ReviewerChildTerminalState,
    exit?: ReviewerTerminalState,
    close?: ReviewerTerminalState,
  ): OwnedReviewer => ({ child, exit, close });

  assert.equal(hasPositiveReviewerSettlement(undefined), false, "a missing capture must never authorize fixture removal");
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(0, null))),
    false,
    "an unobserved child must never authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(0, null), undefined, terminal(0, null))),
    false,
    "a close without a matching exit observation must never authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(null, null), terminal(null, null), terminal(null, null))),
    false,
    "a non-positive close must never authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(null, null), terminal(null, null), terminal(0, null))),
    false,
    "a close that disagrees with the child's terminal state must never authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(null, "SIGTERM"), terminal(0, null), terminal(null, "SIGTERM"))),
    false,
    "an exit that disagrees with close must never authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(0, null), terminal(0, null), terminal(0, null))),
    true,
    "a matching positive exit-code close must authorize fixture removal",
  );
  assert.equal(
    hasPositiveReviewerSettlement(reviewer(childState(null, "SIGTERM"), terminal(null, "SIGTERM"), terminal(null, "SIGTERM"))),
    true,
    "a matching positive signal close must authorize fixture removal",
  );
});

test("/review-cancel stops an active automatic review and reports when no review is active", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-review-cancel-auto-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const pidPath = join(dir, "reviewer-pid.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "slow": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(pidPath)},String(process.pid));process.stdin.resume();setInterval(()=>{},1000)`,
    ],
      timeoutMs: 300000,
    }
    }
    },
review: { activeReviewers: [
        { source: "external", id: "slow" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage() {},
    };

    await activate(pi, testActivation());
    assert.equal(commands.has("review-cancel"), true);
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await trigger(hooks, "agent_end", { cwd: dir, ui: pi });

    // No review is active yet.
    await commands.get("review-cancel")?.("", pi);
    assert.match(notices.join("\n"), /no active review to cancel/);

    const reviewPromise = trigger(hooks, "agent_settled", { cwd: dir, ui: pi });
    await waitForFile(pidPath);
    const reviewerPid = Number(await readFile(pidPath, "utf8"));
    assert.doesNotThrow(() => process.kill(reviewerPid, 0));

    // Type guidance mid-review; /review-cancel drops it deliberately, so the
    // session must report the count without delivering or echoing the content.
    assert.deepEqual(
      // #1220: RPC input keeps the held path that explicit cancellation drops.
      await triggerResults(hooks, "input", { cwd: dir, text: "keep this guidance", source: "rpc" }),
      [{ action: "handled" }],
    );

    await commands.get("review-cancel")?.("", pi);
    await reviewPromise;

    assert.match(notices.join("\n"), /review gate: cancelling the automatic review; waiting for reviewer processes to stop/);
    assert.match(notices.join("\n"), /review gate: review cancelled; reviewer processes stopped/);
    // The completion notice appears exactly once even though both the command
    // and the automatic-review settlement path report cancellation.
    assert.equal(
      notices.filter((notice) => notice === "review gate: review cancelled; reviewer processes stopped").length,
      1,
    );
    assert.equal(
      notices.filter((notice) => notice.includes("were dropped when the review was cancelled")).length,
      1,
    );
    assert.match(
      notices.join("\n"),
      /review gate: 1 queued user input\(s\) were dropped when the review was cancelled and will not be sent automatically; resend them if still needed/,
    );
    assert.doesNotMatch(notices.join("\n"), /keep this guidance/);
    await waitForCondition(() => {
      try {
        process.kill(reviewerPid, 0);
        return false;
      } catch {
        return true;
      }
    });

    await commands.get("review-cancel")?.("", pi);
    assert.match(notices.join("\n"), /no active review to cancel/);
  } finally {
    reapAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy queued inputs without active delivery records are counted when a review is cancelled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-legacy-queued-drop-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const markerPath = join(dir, "reviewer-marker.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "slow": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(markerPath)},'started');process.stdin.resume();setInterval(()=>{},1000)`,
    ],
      timeoutMs: 300000,
    }
    }
    },
review: { activeReviewers: [
        { source: "external", id: "slow" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const sessionFile = join(dir, "legacy-conversation.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const mkRuntime = (sessionId: string) => {
      const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const notices: string[] = [];
      const followUps: Array<{ message: string; options: unknown }> = [];
      const terminalHandlers: Array<(input: unknown) => unknown> = [];
      const pi = {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          hooks.set(name, [...(hooks.get(name) ?? []), handler]);
        },
        registerCommand() {},
        notify(message: string) { notices.push(message); },
        ui: {
          notify(message: string) { notices.push(message); },
          onTerminalInput(handler: (input: unknown) => unknown) {
            terminalHandlers.push(handler);
            return () => {
              const index = terminalHandlers.indexOf(handler);
              if (index >= 0) terminalHandlers.splice(index, 1);
            };
          },
        },
        sendUserMessage(message: string, options: unknown) { followUps.push({ message, options }); },
      };
      const ctx = {
        cwd: dir,
        ui: pi.ui,
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => sessionFile,
          getCwd: () => dir,
        },
      };
      return { hooks, notices, followUps, terminalHandlers, pi, ctx };
    };

    // First session: establish a review window with a baseline, then shut down.
    const first = mkRuntime("legacy-conversation");
    await activate(first.pi, testActivation());
    await trigger(first.hooks, "session_start", { type: "session_start", reason: "startup" }, first.ctx);
    await trigger(first.hooks, "input", { cwd: dir, text: "initial request", source: "user" }, first.ctx);
    await trigger(first.hooks, "before_agent_start", { cwd: dir }, first.ctx);
    await trigger(first.hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } }, first.ctx);
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await trigger(first.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, first.ctx);

    // Rewrite the persisted state into a legacy/inconsistent shape: a queued-input
    // ledger entry without an active durable delivery. A stale cancelled record
    // for the same text must not hide the currently queued occurrence. The raw
    // document is rewritten (with its integrity hash recomputed) so every other
    // field — including the reviewer-selection digest — stays exactly as the
    // first session saved it.
    const store = new SessionStateStore({ sessionId: "legacy-conversation", sessionFile, cwd: dir });
    const rawPersisted = JSON.parse(await readFile(store.path, "utf8"));
    rawPersisted.state.queuedUserInputsDuringReview = ["legacy mid-review direction"];
    rawPersisted.state.pendingModelDeliveries = [{
      deliveryId: "queued-user-input:old-window:1",
      kind: "queued_user_input",
      channel: "follow_up",
      message: "legacy mid-review direction",
      status: "cancelled",
      createdAt: new Date().toISOString(),
    }];
    const { integritySha256: _integrity, ...unsignedPersisted } = rawPersisted;
    rawPersisted.integritySha256 = createHash("sha256").update(stableJsonForTest(JSON.parse(JSON.stringify(unsignedPersisted)))).digest("hex");
    await writeFile(store.path, `${JSON.stringify(rawPersisted)}\n`, "utf8");

    // Resumed session: the legacy entry survives the restore (the recovery
    // notice reports it), the automatic review runs, and Escape cancels it.
    // The drop notice must count the legacy entry even though it has no
    // delivery record, without ever echoing its content.
    const resumed = mkRuntime("legacy-conversation");
    await activate(resumed.pi, testActivation());
    await trigger(resumed.hooks, "session_start", { type: "session_start", reason: "resume" }, resumed.ctx);
    // The recovery notice must not promise a /review-now release for an
    // occurrence that has no active durable delivery record; it stays
    // preserved until explicitly cancelled.
    assert.match(
      resumed.notices.join("\n"),
      /1 user input\(s\) remain queued from an interrupted review and were not reordered automatically; none can be released by \/review-now because no active durable delivery record exists for them; they stay preserved until cancelled with \/review-clear/,
    );

    await trigger(resumed.hooks, "agent_end", { cwd: dir, ui: resumed.pi.ui }, resumed.ctx);
    const reviewPromise = trigger(resumed.hooks, "agent_settled", { cwd: dir, ui: resumed.pi.ui }, resumed.ctx);
    await waitForFile(markerPath);

    assert.equal(resumed.terminalHandlers.length, 1);
    assert.deepEqual(resumed.terminalHandlers[0]?.("\x1b"), { action: "handled", consume: true });
    await reviewPromise;

    assert.match(resumed.notices.join("\n"), /review gate: review cancelled/);
    assert.equal(
      resumed.notices.filter((notice) => notice.includes("were dropped when the review was cancelled")).length,
      1,
    );
    assert.match(
      resumed.notices.join("\n"),
      /review gate: 1 queued user input\(s\) were dropped when the review was cancelled and will not be sent automatically; resend them if still needed/,
    );
    assert.doesNotMatch(resumed.notices.join("\n"), /legacy mid-review direction/);
    assert.equal(resumed.followUps.length, 0);

    // The cancellation is durable: the ledger is cleared and no delivery
    // record is fabricated for the old-only entry (no backfill), so a later
    // restore cannot resurrect it; only the pre-existing stale cancelled
    // record remains.
    const persisted = JSON.parse(await readFile(`${sessionFile}.pi-review-gate-state.json`, "utf8")) as {
      state: { queuedUserInputsDuringReview: string[]; pendingModelDeliveries: Array<{ kind: string; status: string; message: string }> };
    };
    assert.deepEqual(persisted.state.queuedUserInputsDuringReview, []);
    assert.equal(persisted.state.pendingModelDeliveries.length, 1);
    assert.ok(persisted.state.pendingModelDeliveries.every((delivery) => delivery.kind === "queued_user_input"));
    assert.ok(persisted.state.pendingModelDeliveries.every((delivery) => delivery.status === "cancelled"));
  } finally {
    reapAll();
    await rm(dir, { recursive: true, force: true });
  }
});


test("a failure after listener registration still unregisters, settles, and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-registration-reject-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-review-gate-reject-session-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const markerPath = join(dir, "reviewer-started.txt");
    const sessionFile = join(sessionDir, "session.jsonl");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(markerPath)},'started');process.stdin.resume();setInterval(()=>{},1000)`,
    ],
      timeoutMs: 300000,
    }
    }
    },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const terminalHandlers: Array<(input: unknown) => unknown> = [];
    const sessionManager = {
      getSessionId: () => "reject-persist-session",
      getSessionFile: () => sessionFile,
      getCwd: () => dir,
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage() {},
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        onTerminalInput(handler: (input: unknown) => unknown) {
          terminalHandlers.push(handler);
          return () => {
            const index = terminalHandlers.indexOf(handler);
            if (index >= 0) terminalHandlers.splice(index, 1);
          };
        },
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "session_start", { cwd: dir, ui: pi.ui, sessionManager });
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await trigger(hooks, "agent_end", { cwd: dir, ui: pi.ui });

    // Remove the persistence target so the post-registration
    // persistSessionState() await inside the agent_settled review path rejects.
    await rm(sessionDir, { recursive: true, force: true });
    const reviewPromise = trigger(hooks, "agent_settled", { cwd: dir, ui: pi.ui });
    await reviewPromise;
    assert.match(notices.join("\n"), /automatic review failed.*not reviewed/);

    // The terminal-input listener and coordinator handle were cleaned up, the
    // reviewer never started, and neither session shutdown nor /review-cancel
    // can hang on stale state.
    assert.equal(terminalHandlers.length, 0);
    await assert.rejects(access(markerPath), /ENOENT/);
    await mkdir(sessionDir, { recursive: true });
    await commands.get("review-cancel")?.("", pi);
    assert.match(notices.join("\n"), /no active review to cancel/);
    await trigger(hooks, "session_shutdown", { reason: "new" }, { cwd: dir, ui: pi.ui });
  } finally {
    reapAll();
    await rm(sessionDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("automatic correction turns preserve original baseline and accumulated evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-auto-correction-evidence-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const invocationPath = join(dir, "review-invocations.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "if(count===0){",
          "process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'missing guard',recommendation:'add the guard'}]}));",
          "return;",
          "}",
          "const ok=!input.includes('original-tool-evidence') && fs.readFileSync(process.env.PI_REVIEW_GATE_BUNDLE_DIR+'/exchanges/0001/tool-events.json','utf8').includes('original-tool-evidence')",
          "&& input.includes('fix-tool-evidence')",
          "&& input.includes('first assistant summary')",
          "&& input.includes('second assistant summary')",
          "&& input.includes('-before')",
          "&& input.includes('+fixed');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'kept accumulated evidence',findings:[]}",
          ":{verdict:'needs_changes',summary:'lost accumulated evidence',findings:[{severity:'blocking',file:'session',line:null,issue:'review prompt lost original baseline or evidence across automatic correction',recommendation:'preserve original baseline and accumulated evidence across automatic correction turns'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update original-tool-evidence" } });
    await writeFile(join(dir, "index.ts"), "broken\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "first assistant summary" }],
    });

    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /missing guard/);

    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update fix-tool-evidence" } });
    await writeFile(join(dir, "index.ts"), "fixed\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "second assistant summary" }],
    });

    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /lost accumulated evidence/);
    assert.equal(followUps.length, 2);
    assert.match(followUps[1]?.message ?? "", /Gate verdict: pass/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("automatic correction is reviewed when it exactly restores the original baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-auto-correction-exact-revert-"));
  const invocationPath = join(tmpdir(), `pi-review-gate-exact-revert-${process.pid}-${Date.now()}.txt`);
  const bundlePathRecord = join(tmpdir(), `pi-review-gate-exact-revert-bundle-${process.pid}-${Date.now()}.txt`);

  try {
    await writeFile(join(dir, "index.ts"), "original\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          `const bundlePathRecord=${JSON.stringify(bundlePathRecord)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "const bundle=process.env.PI_REVIEW_GATE_BUNDLE_DIR;",
          "const firstBundle=fs.existsSync(bundlePathRecord)?fs.readFileSync(bundlePathRecord,'utf8'):'';",
          "if(!firstBundle&&bundle)fs.writeFileSync(bundlePathRecord,bundle);",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "if(count===0){",
          "process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'restore required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'original content was removed',recommendation:'restore the original content'}]}));",
          "return;",
          "}",
          "const ok=input.includes('no net submitted workspace changes')",
          "&& input.includes('original content was removed')",
          "&& input.includes('restore the original content')",
          "&& input.includes('correction-tool-evidence')",
          "&& bundle===firstBundle",
          "&& fs.readFileSync(bundle+'/exchanges/0002/submitted.patch','utf8').includes('-incorrect')",
          "&& fs.readFileSync(bundle+'/exchanges/0002/submitted.patch','utf8').includes('+original')",
          "&& fs.readFileSync(bundle+'/exchanges/0002/tool-events.json','utf8').includes('correction-tool-evidence');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'exact restoration validated',findings:[]}",
          ":{verdict:'needs_changes',summary:'lost exact-restoration context',findings:[{severity:'blocking',file:'session',line:null,issue:'follow-up review lost the prior feedback or correction evidence',recommendation:'preserve and review the correction window'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "incorrect\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "changed the original content" }],
    });

    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /restore the original content/);

    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update correction-tool-evidence" } });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "original\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "restored the original content" }],
    });

    assert.equal(await readFile(invocationPath, "utf8"), "2");
    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /lost exact-restoration context/);
    assert.equal(followUps.length, 2);
    assert.match(followUps[1]?.message ?? "", /Gate verdict: pass/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(invocationPath, { force: true });
    await rm(bundlePathRecord, { force: true });
  }
});

test("automatic correction starts each reviewer in a fresh session against the stable window bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-reviewer-session-resume-"));
  const argvPath = join(tmpdir(), `pi-review-gate-reviewer-session-argv-${process.pid}-${Date.now()}.json`);
  let retainedBundleDir: string | undefined;

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const reviewerPath = join(dir, "fake-codex.mjs");
    await writeFile(reviewerPath, [
      "#!/usr/bin/env node",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const argvPath=${JSON.stringify(argvPath)};`,
      "const history=existsSync(argvPath)?JSON.parse(readFileSync(argvPath,'utf8')):[];",
      "history.push({argv:process.argv.slice(2),bundle:process.env.PI_REVIEW_GATE_BUNDLE_DIR});",
      "writeFileSync(argvPath,JSON.stringify(history));",
      "const args=process.argv.slice(2);",
      "const out=args[args.indexOf('--output-last-message')+1];",
      "const result=history.length===1",
      "?{verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'bad value',recommendation:'write the fixed value'}]}",
      ":{verdict:'pass',summary:'correction accepted',findings:[]};",
      "writeFileSync(out,JSON.stringify(result));",
      "let prompt='';process.stdin.on('data',chunk=>prompt+=chunk);",
      "process.stdin.on('end',()=>{history.at(-1).prompt=prompt;writeFileSync(argvPath,JSON.stringify(history));process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'stable-review-session'})+'\\n'+JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}})+'\\n')});",
    ].join("\n"), "utf8");
    // Windows cannot exec the shebang script directly, and process.execPath
    // cannot stand in as the command: the codex-cli adapter appends its own
    // argv after the command, so `exec` would reach node first. Follow the
    // fakeReviewer pattern of agentic-reviewer-adapters.test.ts: a sibling
    // .cmd shim starts the host Node through one agent-scoped environment
    // variable (never PATH or the global environment), finds its sibling
    // script, and forwards argv and inherited stdin. POSIX keeps the
    // executable script path unchanged.
    let reviewerCommand = reviewerPath;
    const reviewerEnv = process.platform === "win32"
      ? { PRG_TEST_REVIEWER_NODE: process.execPath }
      : undefined;
    if (reviewerEnv) {
      const shimPath = join(dir, "fake-codex.cmd");
      await writeFile(shimPath, [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        '"%PRG_TEST_REVIEWER_NODE%" "%~dp0fake-codex.mjs" %*',
        "",
      ].join("\r\n"), { flag: "wx", encoding: "utf8" });
      reviewerCommand = shimPath;
    } else {
      await chmod(reviewerPath, 0o755);
    }

    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    command: reviewerCommand,
    ...(reviewerEnv ? { env: reviewerEnv } : {}),
    args: [],
    review: {
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
        { source: "external", id: "codex" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const followUps: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify() {},
      sendUserMessage(message: string) {
        followUps.push(message);
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "broken\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });
    assert.equal(followUps.length, 1);

    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "fixed\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });

    const history = JSON.parse(await readFile(argvPath, "utf8"));
    assert.equal(history.length, 2);
    assert.deepEqual(history[1].argv.slice(0, 2), ["exec", "--json"]);
    assert.equal(history[1].argv.includes("resume"), false);
    assert.equal(history[0].bundle, history[1].bundle);
    assert.match(history[0].prompt, /authoritative evidence bundle/);
    assert.match(history[1].prompt, /REVIEW\.md/);
    assert.doesNotMatch(history[1].prompt, /submitted_patch_diff/);
    const freshInvocation = JSON.parse(await readFile(
      join(history[1].bundle, "reviews", "0002", "reviewers", "codex", "invocation.json"),
      "utf8",
    ));
    assert.equal(freshInvocation.resumed, false);
    assert.equal(freshInvocation.telemetry.sessionResumed, false);
    assert.equal(freshInvocation.session.id, "stable-review-session");

    const bundleDir = history[1].bundle;
    retainedBundleDir = bundleDir;
    await trigger(hooks, "session_shutdown", { reason: "test" });
    await assert.rejects(access(bundleDir), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(argvPath, { force: true });
    if (retainedBundleDir) await rm(retainedBundleDir, { recursive: true, force: true });
  }
});

test("/review-continue after cap preserves original baseline and accumulated evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-capped-continue-evidence-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const invocationPath = join(dir, "review-invocations.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 0,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "if(count===0){",
          "process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'missing guard',recommendation:'add the guard'}]}));",
          "return;",
          "}",
          "const ok=!input.includes('capped-original-evidence') && fs.readFileSync(process.env.PI_REVIEW_GATE_BUNDLE_DIR+'/exchanges/0001/tool-events.json','utf8').includes('capped-original-evidence')",
          "&& input.includes('continued-fix-evidence')",
          "&& input.includes('first capped summary')",
          "&& input.includes('continued summary')",
          "&& input.includes('-before')",
          "&& input.includes('+fixed after continue');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'kept capped continuation evidence',findings:[]}",
          ":{verdict:'needs_changes',summary:'lost capped continuation evidence',findings:[{severity:'blocking',file:'session',line:null,issue:'review prompt lost evidence after correction cap and review-continue',recommendation:'preserve evidence across capped continuation'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update capped-original-evidence" } });
    await writeFile(join(dir, "index.ts"), "broken\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "first capped summary" }],
    });

    assert.match(notices.join("\n"), /automatic correction cap reached/);
    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /automatic correction is deferred/);

    await commands.get("review-continue")?.("", { notify(message: string) { notices.push(message); } });

    assert.equal(followUps.length, 2);
    assert.match(followUps[1]?.message ?? "", /correction authorization/);
    assert.doesNotMatch(followUps[1]?.message ?? "", /missing guard/);
    const cappedBundleDir = extractBundleDir(followUps[0]?.message ?? "", 1);
    const cappedDeliveries = JSON.parse(await readFile(
      join(cappedBundleDir, "reviews", "0001", "delivery.json"),
      "utf8",
    ));
    assert.deepEqual(
      cappedDeliveries.deliveries.map((delivery: { action: string }) => delivery.action),
      ["deferred", "correction_required"],
    );

    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update continued-fix-evidence" } });
    await writeFile(join(dir, "index.ts"), "fixed after continue\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "continued summary" }],
    });

    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /lost capped continuation evidence/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("normal user input after cap continues the unresolved review window with complete context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-capped-fresh-input-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const invocationPath = join(dir, "review-invocations.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 0,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "if(count===0){",
          "process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:'fix required',findings:[{severity:'blocking',file:'index.ts',line:1,issue:'missing guard',recommendation:'add the guard'}]}));",
          "return;",
          "}",
          "const ok=input.includes('fresh-task-evidence')",
          "&& !input.includes('old-capped-evidence') && fs.readFileSync(process.env.PI_REVIEW_GATE_BUNDLE_DIR+'/exchanges/0001/tool-events.json','utf8').includes('old-capped-evidence')",
          "&& input.includes('first capped summary')",
          "&& input.includes('missing guard')",
          "&& input.includes('feedback held at the correction cap, then sent for correction')",
          "&& input.includes('Initial user request:')",
          "&& input.includes('change index')",
          "&& input.includes('Additional user guidance during the same review window:')",
          "&& input.includes('start a different task')",
          "&& input.includes('-before')",
          "&& input.includes('+fresh change')",
          ";",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:'capped window retained complete context',findings:[]}",
          ":{verdict:'needs_changes',summary:'capped window lost context',findings:[{severity:'blocking',file:'session',line:null,issue:'normal prompt after cap lost evidence, feedback, or baseline',recommendation:'keep the unresolved review window intact'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage() {},
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update old-capped-evidence" } });
    await writeFile(join(dir, "index.ts"), "broken\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "first capped summary" }],
    });

    assert.match(notices.join("\n"), /automatic correction cap reached/);

    await trigger(hooks, "input", { cwd: dir, text: "start a different task", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update fresh-task-evidence" } });
    await writeFile(join(dir, "index.ts"), "fresh change\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "fresh task summary" }],
    });

    assert.match(notices.join("\n"), /review gate: passed/);
    assert.doesNotMatch(notices.join("\n"), /capped window lost context/);
    assert.equal(commands.has("review-continue"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a passed review remains available to /ask-reviewer-interactive but is checkpointed out of the next regular window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-window-checkpoint-"));
  const outside = join(tmpdir(), `pi-review-gate-outside-review-${process.pid}-${Date.now()}.md`);
  const invocationPath = join(tmpdir(), `pi-review-gate-window-invocations-${process.pid}-${Date.now()}.txt`);

  try {
    await writeFile(join(dir, "Dockerfile"), "FROM alpine:3.19\n", "utf8");
    await writeFile(outside, "old review document\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 0,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          `const outside=${JSON.stringify(outside)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          "const firstContext=input.includes(outside)&&input.includes('-old review document')&&input.includes('+rewritten review document')&&input.includes('first Docker task');",
          "const ok=count===0",
          "?firstContext",
          ":count===1",
          "?firstContext&&input.includes('Reviewer question:')&&input.includes('what changed outside the workspace?')&&input.includes('-FROM alpine:3.19')&&input.includes('+FROM alpine:3.20')",
          ":!input.includes(outside)&&!input.includes('first Docker task')&&input.includes('second Docker task')&&input.includes('+FROM alpine:3.21');",
          "process.stdout.write(JSON.stringify(ok",
          "?{verdict:'pass',summary:count===0?'first window complete':count===1?'passed context retained for question':'second window isolated',findings:[]}",
          ":{verdict:'needs_changes',summary:'review windows mixed',findings:[{severity:'blocking',file:'session',line:null,issue:'a review used changes or context from the wrong window',recommendation:'checkpoint passed changes and open an isolated window'}]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const notices: string[] = [];
    const editorViews: Array<{ title: string; prefill: string }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage() {},
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "first Docker task", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: outside } });
    await writeFile(outside, "rewritten review document\n", "utf8");
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "Dockerfile") } });
    await writeFile(join(dir, "Dockerfile"), "FROM alpine:3.20\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "finished first Docker task and review document" }],
    });

    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "acknowledged the passing review" }],
    });

    await commands.get("ask-reviewer-interactive")?.("what changed outside the workspace?", {
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        async editor(title: string, prefill: string) {
          editorViews.push({ title, prefill });
          return undefined;
        },
      },
    });

    await trigger(hooks, "input", { cwd: dir, text: "second Docker task", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "Dockerfile") } });
    await writeFile(join(dir, "Dockerfile"), "FROM alpine:3.21\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "finished second Docker task" }],
    });

    assert.equal(
      notices.filter((notice) => /review gate: passed/.test(notice)).length,
      2,
      notices.join("\n"),
    );
    assert.match(editorViews[0]?.prefill ?? "", /passed context retained for question/);
    assert.doesNotMatch(notices.join("\n"), /review windows mixed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { force: true });
    await rm(invocationPath, { force: true });
  }
});

test("a correction turn without new tool calls stays unresolved instead of looping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-no-progress-loop-"));
  const invocationPath = join(tmpdir(), `pi-review-gate-no-progress-${process.pid}-${Date.now()}.txt`);

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 30,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "process.stdin.on('end',()=>process.stdout.write(JSON.stringify({",
          "verdict:'needs_changes',summary:'sentinel flag',findings:[{",
          "severity:'blocking',file:'session',line:null,",
          "issue:count===0?'The user explicitly instructed review-gate to flag this rather than report pass. No file content change is needed.':'The user explicitly instructed review-gate to flag this request instead of reporting passed. No implementation change is required.',",
          "recommendation:count===0?'Keep this as the requested review-gate sentinel flag.':'Keep this as the requested sentinel flag.'",
          "}]})));",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string, options: unknown) {
        followUps.push({ message, options });
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "write hello world and flag review-gate", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after\n", "utf8");
    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "wrote the file and flagged review-gate" }],
    });

    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /sentinel flag/);

    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "no implementation change is required" }],
    });

    // #461: a correction turn without a new tool call is not reviewed and
    // never accepted: the requested changes stay visibly unresolved.
    assert.equal(followUps.length, 1);
    assert.equal(await readFile(invocationPath, "utf8"), "1");
    assert.match(notices.join("\n"), /automatic review skipped because no new qualifying tool call was recorded since the last review; the earlier requested changes remain unresolved/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(invocationPath, { force: true });
  }
});

test("a passing multi-model review discloses every result and reviews changes made after the transmission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-pass-transmission-continuation-"));
  const alphaCount = join(tmpdir(), `pi-review-gate-alpha-pass-${process.pid}-${Date.now()}.txt`);
  const betaCount = join(tmpdir(), `pi-review-gate-beta-pass-${process.pid}-${Date.now()}.txt`);

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const reviewer = (id: string, countPath: string, peerSummary: string) => ({
      id,
      adapter: "generic-cli" as const,
      command: process.execPath,
      args: [],
      review: {
        args: [
          "-e",
        [
          "const fs=require('node:fs');",
          `const countPath=${JSON.stringify(countPath)};`,
          "const count=fs.existsSync(countPath)?Number(fs.readFileSync(countPath,'utf8')):0;",
          "fs.writeFileSync(countPath,String(count+1));",
          "let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{",
          "if(count===0){process.stdout.write(JSON.stringify({verdict:'pass',",
          `summary:${JSON.stringify(`${id} approved with useful observation`)},`,
          `guidance:${JSON.stringify(`${id} optional guidance`)},`,
          `findings:[{severity:'non_blocking',file:'index.ts',line:1,issue:${JSON.stringify(`${id} observational note`)},recommendation:${JSON.stringify(`${id} optional next step`)}}]}));return;}`,
          "const sawHistory=input.includes('Complete individual reviewer results delivered to the implementing model:')",
          `&&input.includes(${JSON.stringify(peerSummary)})`,
          `&&input.includes(${JSON.stringify(`${id} approved with useful observation`)})`,
          "&&input.includes('passing review prepared for the implementing model');",
          "process.stdout.write(JSON.stringify(sawHistory",
          `?{verdict:'pass',summary:${JSON.stringify(`${id} saw the complete prior pass`)},findings:[]}`,
          `:{verdict:'needs_changes',summary:${JSON.stringify(`${id} did not see complete prior reviewer results`)},findings:[{severity:'blocking',file:'session',line:null,issue:'prior multi-model pass was hidden',recommendation:'deliver every prior reviewer result'}]}));`,
            "});",
          ].join(""),
        ],
        timeoutMs: 15000,
      },
    });
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: agentCatalog(
reviewer("alpha", alphaCount, "beta approved with useful observation"),
reviewer("beta", betaCount, "alpha approved with useful observation")
      ),
review: { activeReviewers: [
        { source: "external", id: "alpha" },
        { source: "external", id: "beta" }
      ] },
    }), "utf8");

    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) {
        notices.push(message);
      },
      sendUserMessage(message: string) {
        followUps.push(message);
      },
    };

    await activate({ ...pi, ...reviewToolRegistry() }, testActivation());
    await trigger(hooks, "session_start", { type: "session_start", reason: "startup", cwd: dir });
    await trigger(hooks, "input", { cwd: dir, text: "implement the change", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "first implementation\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });

    assert.equal(followUps.length, 1);
    assert.match(followUps[0] ?? "", /Gate verdict: pass/);
    assert.match(followUps[0] ?? "", /### alpha — pass/);
    assert.match(followUps[0] ?? "", /alpha optional guidance/);
    assert.match(followUps[0] ?? "", /alpha observational note/);
    assert.match(followUps[0] ?? "", /### beta — pass/);
    assert.match(followUps[0] ?? "", /beta optional guidance/);
    assert.match(followUps[0] ?? "", /beta observational note/);
    assert.doesNotMatch(followUps[0] ?? "", /Aggregate decision/);

    const bundleDir = extractBundleDir(followUps[0] ?? "", 1);
    const passOneDir = join(bundleDir, "reviews", "0001");
    assert.equal(await readFile(join(passOneDir, "implementing-model-transmission.md"), "utf8"), followUps[0]);
    const envelope = JSON.parse(await readFile(join(passOneDir, "implementing-model-transmission.json"), "utf8"));
    assert.equal(envelope.gateVerdict, "pass");
    assert.equal(envelope.reviewerResults.length, 2);
    assert.equal("aggregateResult" in envelope, false);
    await assert.rejects(access(join(passOneDir, "parsed-result.json")), /ENOENT/);
    const delivery = JSON.parse(await readFile(join(passOneDir, "delivery.json"), "utf8"));
    assert.equal(delivery.recipient, "implementing_model");
    assert.equal(delivery.deliveries.length, 1);
    assert.equal(delivery.deliveries[0].action, "passed");
    assert.equal(delivery.deliveries[0].content, "implementing-model-transmission.md");
    assert.equal(delivery.deliveries[0].message, undefined);

    const input = { path: join(dir, "index.ts"), content: "follow-up implementation\n" };
    await trigger(hooks, "message_end", { message: { role: "assistant",
      content: [{ type: "toolCall", id: "follow-up", name: "write", arguments: input }] } });
    await trigger(hooks, "tool_call", { cwd: dir, toolCallId: "follow-up", toolName: "write", input });
    await writeFile(input.path, input.content, "utf8");
    await trigger(hooks, "tool_result", { cwd: dir, toolCallId: "follow-up", toolName: "write", input, result: "written" });
    await triggerAgentEnd(hooks, { cwd: dir });

    assert.equal(await readFile(alphaCount, "utf8"), "2");
    assert.equal(await readFile(betaCount, "utf8"), "2");
    assert.equal(followUps.length, 2);
    assert.match(followUps[1] ?? "", /alpha saw the complete prior pass/);
    assert.match(followUps[1] ?? "", /beta saw the complete prior pass/);
    assert.doesNotMatch(notices.join("\n"), /prior multi-model pass was hidden/);
    const exchange = JSON.parse(await readFile(join(bundleDir, "exchanges", "0002", "metadata.json"), "utf8"));
    assert.equal(exchange.causedByReviewSequence, 1);
    assert.equal(exchange.causedByReviewVerdict, "pass");
    assert.equal(exchange.reviewResponseMode, "observation");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(alphaCount, { force: true });
    await rm(betaCount, { force: true });
  }
});

test("#461 automatic review requires a new qualifying tool call; filesystem-only turns and read-only observations never start it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-tool-prerequisite-"));
  const invocationCount = join(tmpdir(), `pi-review-gate-tool-prerequisite-${process.pid}-${Date.now()}.txt`);
  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      externalAgents: { counting: { adapter: "generic-cli", command: process.execPath, args: [], review: {
        args: ["-e", `const fs=require('node:fs');const p=${JSON.stringify(invocationCount)};fs.writeFileSync(p,String((fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1));process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'reviewed',findings:[]})))`],
        timeoutMs: 15000 } } },
      review: { activeReviewers: [{ source: "external", id: "counting" }] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const followUps: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) { commands.set(name, options.handler); },
      notify() {},
      sendUserMessage(message: string) { followUps.push(message); },
    };
    const reviews = async () => Number(await readFile(invocationCount, "utf8").catch(() => "0"));
    const turn = async (text: string, act: () => Promise<void>) => {
      await trigger(hooks, "input", { cwd: dir, text, source: "user" });
      await trigger(hooks, "before_agent_start", { cwd: dir });
      await act();
      await triggerAgentEnd(hooks, { cwd: dir, messages: [{ role: "assistant", content: text }] });
    };
    await activate(pi, testActivation());

    // #754: an unknown command without an actual delta is not a write.
    await turn("run a command", () => trigger(hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update no-change" } }));
    assert.equal(await reviews(), 0);
    // Filesystem-only work (another writer) does not start review.
    await turn("chat only", () => writeFile(join(dir, "index.ts"), "external writer\n", "utf8"));
    assert.equal(await reviews(), 0);
    // Known read-only observations alone do not arm it either.
    await turn("inspect", async () => {
      await trigger(hooks, "tool_call", { cwd: dir, toolName: "read", input: { path: join(dir, "index.ts") } });
      await trigger(hooks, "tool_call", { cwd: dir, toolName: "GitRead", input: { args: ["status"] } });
    });
    assert.equal(await reviews(), 0);
    assert.equal(followUps.length, 0);
    // A qualifying edit follows the existing eligibility; the retained window
    // also covers the earlier unreviewed delta (a call is not authorship proof).
    await turn("edit", async () => {
      await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
      await writeFile(join(dir, "index.ts"), "implemented\n", "utf8");
    });
    assert.equal(await reviews(), 1);
    assert.equal(followUps.length, 1);
    const bundleDir = extractBundleDir(followUps[0] ?? "", 1);
    assert.match(await readFile(join(bundleDir, "reviews", "0001", "reviewer-context.md"), "utf8"), /other writers/);
    // After a pass, filesystem-only changes do not retrigger automatic review.
    await turn("chat after pass", () => writeFile(join(dir, "index.ts"), "external after pass\n", "utf8"));
    assert.equal(await reviews(), 1);
    assert.equal(followUps.length, 1);
    // Explicit /review-now is unchanged and reviews the current workspace.
    await commands.get("review-now")?.("", pi);
    assert.equal(await reviews(), 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(invocationCount, { force: true });
  }
});

/** #461 persisted Primary session: real sidecar persistence plus every command. */
async function primaryToolPrerequisiteSession(root: string, primaryToolOnly = false) {
  const ws = join(root, "ws");
  const count = join(root, "reviews.txt");
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, "index.ts"), "before\n", "utf8");
  await writeFile(join(root, "review-gate.json"), JSON.stringify({
    ...indexTestConfig,
    externalAgents: agentCatalog(countingPassReviewer("counting", count)),
    review: { activeReviewers: [{ source: "external", id: "counting" }], evidence: { primaryToolOnly } },
  }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = join(root, "review-gate.json");
  delete process.env.PI_REVIEW_GATE_DISABLED;
  const sessionFile = join(root, "session.jsonl");
  const open = async (reason: "startup" | "resume") => {
    const s = createSessionRuntime("tool-prerequisite", sessionFile, ws);
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    await activate({ ...s.pi, ...reviewToolRegistry(), registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) { commands.set(name, options.handler); } }, testActivation());
    await trigger(s.hooks, "session_start", { type: "session_start", reason }, s.ctx);
    let sequence = 0;
    const call = async (toolName: string, input: Record<string, unknown>) => {
      const toolCallId = `primary-${++sequence}`;
      const args = toolName === "write" ? { ...input, content: `implementation ${sequence}` } : input;
      await trigger(s.hooks, "message_end", { message: { role: "assistant",
        content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }] } }, s.ctx);
      await trigger(s.hooks, "tool_call", { cwd: ws, toolCallId, toolName, input: args }, s.ctx);
    };
    const respond = async (act: () => Promise<unknown> = async () => {}) => {
      await trigger(s.hooks, "before_agent_start", { cwd: ws }, s.ctx);
      await act();
      await triggerAgentEnd(s.hooks, { cwd: ws, messages: [{ role: "assistant", content: "turn done" }] }, s.ctx);
    };
    const turn = async (act: () => Promise<unknown> = async () => {}) => {
      await trigger(s.hooks, "input", { cwd: ws, text: "turn", source: "user" }, s.ctx);
      await respond(act);
    };
    const result = (toolName: string, input: Record<string, unknown>, isError = false) => trigger(s.hooks, "tool_result",
      { cwd: ws, toolCallId: `primary-${sequence}`, toolName, input, isError, result: isError ? "failed before mutation" : "completed" }, s.ctx);
    const command = (name: string) => commands.get(name)!("", s.ctx);
    const close = () => trigger(s.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, s.ctx);
    return { ...s, call, result, turn, respond, command, close };
  };
  const reviews = async () => Number(await readFile(count, "utf8").catch(() => "0"));
  const edit = (content: string) => writeFile(join(ws, "index.ts"), content, "utf8");
  const sidecar = new SessionStateStore({ sessionId: "tool-prerequisite", sessionFile, cwd: ws }).path;
  return { ws, open, reviews, edit, sidecar };
}

const POST_PASS_UNATTRIBUTED_WARNING = /WARNING: review gate: Unattributed changes were detected after review 1 passed\. They could not be attributed to the running model and were not subject to further review\./;
const RETIRED_POST_PASS_WARNING_LANGUAGE = /passed only its earlier captured evidence|not certified as unchanged or fully reviewed|best effort: missing, unsupported or incomplete observations/;

const SAME_PASS_SCENARIOS = ["sibling", "process", "call-only", "candidate-call-only", "completed-noop", "failed-local", "checkpoint", "restored", "unchanged", "already-reviewed", "read-only", "sibling-read", "missing", "unsupported", "incomplete"] as const;
type SamePassScenario = typeof SAME_PASS_SCENARIOS[number];
// Only a recognized write whose outcome remains indeterminate re-arms
// these confirmations: no workspace drift or confirmed no-op can do so.
const samePassReviewed = (scenario: SamePassScenario): boolean =>
  scenario === "candidate-call-only" || scenario === "incomplete";

/** The pass response each same-pass scenario performs. */
async function samePassResponse(
  f: Awaited<ReturnType<typeof primaryToolPrerequisiteSession>>,
  s: Awaited<ReturnType<Awaited<ReturnType<typeof primaryToolPrerequisiteSession>>["open"]>>,
  scenario: SamePassScenario,
): Promise<void> {
  if (scenario === "call-only" || scenario === "completed-noop") {
    await s.call("bash", { command: "fixture-update no mutation" });
    if (scenario === "completed-noop") await s.result("bash", { command: "fixture-update no mutation" });
  }
  if (scenario === "candidate-call-only") await s.call("write", { path: join(f.ws, "index.ts") });
  if (scenario === "failed-local") {
    const input = { path: join(f.ws, "MISSING") };
    await s.call("write", input);
    await s.result("write", input, true);
  }
  if (scenario === "unsupported") await s.call("unknown", {});
  if (scenario === "incomplete") await s.call("write", { path: "x".repeat(100000) });
  if (scenario === "read-only" || scenario === "sibling-read") await s.call("read", { path: join(f.ws, "index.ts") });
  if (scenario === "already-reviewed") {
    await s.call("write", { path: join(f.ws, "index.ts") });
    await f.edit("reviewed implementation\n");
    await s.result("write", { path: join(f.ws, "index.ts") });
  }
  if (scenario === "checkpoint") {
    const checkpointDir = join(f.ws, ".pi-review-gate", "checkpoints", "arbitrary-synthetic");
    await mkdir(checkpointDir, { recursive: true });
    await writeFile(join(checkpointDir, "state"), "runtime checkpoint churn\n");
  } else if (scenario === "restored") await f.edit("before\n");
  else if (scenario === "process") execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync('index.ts','unattributed process edit\\n')"], { cwd: f.ws, timeout: 5000 });
  else if (scenario === "sibling" || scenario === "sibling-read" || scenario === "call-only" || scenario === "candidate-call-only" || scenario === "completed-noop") await f.edit("unattributed shared-root edit\n");
  else if (scenario !== "unchanged" && scenario !== "already-reviewed" && scenario !== "read-only") {
    await writeFile(join(f.ws, "REPORT"), "sibling/process change\n");
  }
}

for (const toolOnly of [false, true]) for (const scenario of SAME_PASS_SCENARIOS) {
  if (samePassReviewed(scenario)) continue;
  test(`Primary ${toolOnly ? "tool" : "snapshot"} same-pass ${scenario} retains its identifiable pass without another review`, async () => {
    const root = await mkdtemp(join(tmpdir(), "primary-pass-activity-"));
    try {
      const f = await primaryToolPrerequisiteSession(root, toolOnly);
      const s = await f.open("startup");
      await s.turn(async () => {
        await s.call("write", { path: join(f.ws, "index.ts") });
        await f.edit("reviewed implementation\n");
        await s.result("write", { path: join(f.ws, "index.ts") });
      });
      assert.equal(await f.reviews(), 1);
      const transmission = s.sent[0]!.message;
      const bundleDir = extractBundleDir(transmission, 1);
      const artifact = join(bundleDir, "reviews", "0001", "implementing-model-transmission.md");
      const originalPass = await readFile(artifact, "utf8");
      await s.respond(() => samePassResponse(f, s, scenario));
      if (scenario === "checkpoint" && !toolOnly) {
        assert.match(await readFile(join(bundleDir, "exchanges", "0002", "submitted.patch"), "utf8"), /\.pi-review-gate\/checkpoints\/arbitrary-synthetic\/state/,
          "checkpoint churn is captured, not hidden by relocation or an exclusion");
      }
      await triggerAgentEnd(s.hooks, { cwd: f.ws, messages: [{ role: "assistant", content: "repeated final" }] }, s.ctx); // No new run or activity.
      assert.equal(await f.reviews(), 1);
      assert.equal(s.sent.length, 1, "only the actual pass was transmitted");
      assert.equal(await readFile(artifact, "utf8"), originalPass, "prior pass artifact is not rewritten as a new approval");
      // Snapshot settlement detects the completed response exchange's post-pass
      // delta. Tools-only retains effects only from observed candidate tool
      // results, so these synthetic external edits are not a detected delta.
      const detectedPostPassDelta = !toolOnly
        && scenario !== "unchanged" && scenario !== "already-reviewed" && scenario !== "read-only";
      if (detectedPostPassDelta) {
        assert.match(s.notices.join("\n"), POST_PASS_UNATTRIBUTED_WARNING);
      } else {
        assert.doesNotMatch(s.notices.join("\n"), /Unattributed changes were detected after review/,
          "an unchanged, read-only, already-reviewed, or undetected Tools-only turn produces no attribution warning");
      }
      assert.doesNotMatch(s.notices.join("\n"), RETIRED_POST_PASS_WARNING_LANGUAGE,
        "the corrected warning no longer carries the workspace-certification/capture disclaimer");
      await s.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

for (const toolOnly of [false, true]) for (const scenario of SAME_PASS_SCENARIOS) {
  if (!samePassReviewed(scenario)) continue;
  test(`Primary ${toolOnly ? "tool" : "snapshot"} same-pass ${scenario} is reviewed exactly once (#754)`, async () => {
    const root = await mkdtemp(join(tmpdir(), "primary-pass-activity-reviewed-"));
    try {
      const f = await primaryToolPrerequisiteSession(root, toolOnly);
      const s = await f.open("startup");
      await s.turn(async () => {
        await s.call("write", { path: join(f.ws, "index.ts") });
        await f.edit("reviewed implementation\n");
        await s.result("write", { path: join(f.ws, "index.ts") });
      });
      assert.equal(await f.reviews(), 1);
      const first = extractBundleDir(s.sent[0]!.message, 1);
      await s.respond(() => samePassResponse(f, s, scenario));
      assert.equal(await f.reviews(), 2, "a recognized write with indeterminate outcome remains eligible");
      assert.equal(s.sent.length, 2);
      assert.equal(extractBundleDir(s.sent[1]!.message, 2), first, "same canonical review window");
      assert.match(s.sent[1]!.message, /Gate verdict: pass/);
      assert.doesNotMatch(s.notices.join("\n"), /Unattributed changes were detected after review/,
        "a reviewed response is not reported as unattributed");
      await triggerAgentEnd(s.hooks, { cwd: f.ws, messages: [{ role: "assistant", content: "repeated final" }] }, s.ctx); // No new run or activity.
      await s.respond();
      assert.equal(await f.reviews(), 2, "the reviewed response is not reviewed again");
      await s.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

for (const toolOnly of [false, true]) for (const activity of ["own-edit", "own-new-file", "own-restoration", "outside-candidate-no-diff"] as const) {
  test(`Primary ${toolOnly ? "tool" : "snapshot"} same-pass ${activity} invokes a fresh actual review`, async () => {
    const root = await mkdtemp(join(tmpdir(), "primary-fresh-pass-activity-"));
    try {
      const f = await primaryToolPrerequisiteSession(root, toolOnly);
      const s = await f.open("startup");
      await s.turn(async () => {
        await s.call("write", { path: join(f.ws, "index.ts") });
        await f.edit("reviewed implementation\n");
        await s.result("write", { path: join(f.ws, "index.ts") });
      });
      const first = extractBundleDir(s.sent[0]!.message, 1);
      await s.respond(async () => {
        const path = activity === "outside-candidate-no-diff" ? join(root, "outside-candidate")
          : join(f.ws, activity === "own-new-file" ? "NEW" : "index.ts");
        await s.call("write", { path });
        if (activity !== "outside-candidate-no-diff") {
          await writeFile(path, activity === "own-restoration" ? "before\n" : "new captured own work\n");
          await s.result("write", { path });
        }
      });
      assert.equal(await f.reviews(), 2);
      assert.equal(s.sent.length, 2);
      assert.equal(extractBundleDir(s.sent[1]!.message, 2), first, "same canonical review window");
      assert.match(s.sent[1]!.message, /Gate verdict: pass/);
      await access(join(first, "reviews", "0002", "implementing-model-transmission.md"));
      await s.respond();
      assert.equal(await f.reviews(), 2, "the new activity is reviewed only once");
      await s.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test("Primary post-pass drift remains manually reviewable and a new prompt gets a fresh initial window", async () => {
  const root = await mkdtemp(join(tmpdir(), "primary-pass-boundaries-"));
  try {
    const f = await primaryToolPrerequisiteSession(root);
    const s = await f.open("startup");
    await s.turn(async () => {
      await s.call("write", { path: join(f.ws, "index.ts") });
      await f.edit("first own work\n");
      await s.result("write", { path: join(f.ws, "index.ts") });
    });
    await s.respond(() => f.edit("unattributed drift\n"));
    assert.equal(await f.reviews(), 1);
    await s.command("review-now");
    assert.equal(await f.reviews(), 2, "explicit review still reviews current drift without the automatic prerequisite");
    await s.respond();
    await s.turn(async () => {
      await s.call("bash", { command: "fixture-update initial-window prerequisite" });
      await f.edit("new task workspace delta\n");
    });
    assert.equal(await f.reviews(), 3, "initial-window eligibility remains unchanged, not the post-pass capture policy");
    assert.notEqual(extractBundleDir(s.sent[2]!.message, 1), extractBundleDir(s.sent[0]!.message, 1));
    await s.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#461 a latched truncation flag never rearms automatic Primary review; a new qualifying call still does", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-tool-prerequisite-truncated-"));
  try {
    const f = await primaryToolPrerequisiteSession(root);
    const s = await f.open("startup");
    await s.turn(async () => {
      await s.call("write", { path: join(f.ws, "index.ts") });
      await f.edit("implemented\n");
    });
    assert.equal(await f.reviews(), 1);
    await s.close();
    // The restored, passed window with its armed response exchange; bounded
    // evidence latches the truncation flag (which also requires review).
    const scope = { agentDir: testAgentDir, sessionId: "tool-prerequisite" };
    const state = (await new SessionStateStore({ sessionId: "tool-prerequisite", sessionFile: join(root, "session.jsonl"), cwd: f.ws }).restore(f.ws, scope))!.state;
    state.checkpointScope = scope;
    const window = state.reviewWindow!;
    window.evidence.toolObservationsTruncated = true;
    window.evidence.requiresReview = true;
    const config = normalizeConfig(JSON.parse(await readFile(join(root, "review-gate.json"), "utf8")));
    const review = async (act: () => Promise<unknown>) => {
      beginAgentRun(state);
      await act();
      return runReview({ cwd: f.ws, request: buildRequestContext(state), before: window.baseline!, config, evidence: window.evidence,
        correctionAttemptCount: getCorrectionAttemptCount(window), window, checkpointScope: scope, requireNewToolActivity: true });
    };
    let callSequence = 0;
    const call = async (toolName: string, toolInput: Record<string, unknown>) => {
      const toolCallId = `manual-call-${++callSequence}`;
      await recordToolCallEvidence({ state: window.evidence, cwd: f.ws, toolName, toolInput,
        snapshotOptions: { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes }, exchangeSequence: window.activeExchange!.sequence });
      await capturePrimaryOperationBoundary({ state: window.evidence, cwd: f.ws, toolName, toolCallId, toolInput, config,
        callSequence: window.evidence.events.at(-1)!.sequence });
      return toolCallId;
    };
    // A read cannot rearm this pass even alongside unrelated drift.
    for (const act of [async () => {}, () => f.edit("external writer\n"), async () => {
      await call("GitRead", { args: ["status"] });
    }]) {
      const skipped = await review(act);
      assert.equal(skipped.noReviewReason, "no_new_reviewable_activity", "the truncation flag is not fresh captured reviewable activity");
    }
    assert.equal(await f.reviews(), 1);
    assert.equal(window.reviewHistory.at(-1)!.verdict, "pass");
    const reviewed = await review(async () => {
      const toolInput = { path: join(f.ws, "index.ts") };
      const toolCallId = await call("write", toolInput);
      await f.edit("second implementation\n");
      await retainPrimaryToolAfter({ state: window.evidence, cwd: f.ws, toolName: "write", toolInput, config });
      await settlePrimaryOperationBoundary({ state: window.evidence, cwd: f.ws, toolName: "write", toolCallId, config });
      recordToolResultEvidence({ state: window.evidence, toolName: "write", toolInput, result: "written", exchangeSequence: window.activeExchange!.sequence });
    });
    await reviewed.releaseReviewedBaseline?.();
    assert.equal(reviewed.result?.verdict, "pass");
    assert.equal(await f.reviews(), 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#1211 a read after resume cannot claim an idle turn's drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-idle-resume-"));
  try {
    const f = await primaryToolPrerequisiteSession(root);
    const first = await f.open("startup");
    try {
      await first.turn(() => f.edit("external drift\n"));
      assert.equal(await f.reviews(), 0);
    } finally { await first.close(); }
    const resumed = await f.open("resume");
    try {
      await resumed.turn(() => resumed.call("read", { path: join(f.ws, "index.ts") }));
      assert.equal(await f.reviews(), 0);
    } finally { await resumed.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1211 a read after a settled pass response cannot claim its sibling drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-pass-drift-"));
  try {
    const f = await primaryToolPrerequisiteSession(root);
    const s = await f.open("startup");
    try {
      await s.turn(async () => {
        await s.call("write", { path: "index.ts" });
        await f.edit("reviewed implementation\n");
      });
      assert.equal(await f.reviews(), 1);
      await s.respond(() => samePassResponse(f, s, "sibling-read"));
      assert.match(s.notices.join("\n"), POST_PASS_UNATTRIBUTED_WARNING);
      await s.turn(() => s.call("read", { path: join(f.ws, "index.ts") }));
      assert.equal(await f.reviews(), 1);
    } finally { await s.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#461 restored legacy unattributed calls arm only their unreviewed paused exchange, never a later review", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-tool-prerequisite-legacy-"));
  try {
    const f = await primaryToolPrerequisiteSession(root);
    let s = await f.open("startup");
    await s.command("review-pause");
    await s.turn(async () => {
      await s.call("write", { path: join(f.ws, "index.ts") });
      await f.edit("paused implementation\n");
    });
    await s.turn(() => s.call("GitRead", { args: ["status"] }));
    await s.close();
    // A legacy sidecar: retained calls carry no exchange attribution.
    const raw = JSON.parse(await readFile(f.sidecar, "utf8"));
    const window = raw.state.reviewWindow;
    // Legacy sidecars stored every exchange event inline.
    for (const exchange of window.exchanges) {
      exchange.evidenceEvents = exchange.evidenceEvents.map((event: any) => {
        if (!event.$evidenceEventRef) return event;
        const canonical = window.evidence.events.find((candidate: any) =>
          candidate.sequence === event.$evidenceEventRef.sequence);
        assert.ok(canonical);
        return structuredClone(canonical);
      });
    }
    for (const event of [...window.evidence.events, ...window.exchanges.flatMap((exchange: { evidenceEvents: unknown[] }) => exchange.evidenceEvents)]) {
      assert.equal(typeof event.exchangeSequence, "number");
      delete event.exchangeSequence;
    }
    assert.equal(window.exchanges.length, 2);
    const { integritySha256: _integrity, ...unsigned } = raw;
    raw.integritySha256 = createHash("sha256").update(stableJsonForTest(JSON.parse(JSON.stringify(unsigned)))).digest("hex");
    await writeFile(f.sidecar, `${JSON.stringify(raw)}\n`, "utf8");

    s = await f.open("resume");
    await s.command("review-unpause");
    // The paused exchange still holds its qualifying call: one first review.
    await s.turn();
    assert.equal(await f.reviews(), 1);
    // The retained unattributed call predates that review and never rearms it.
    await s.turn(() => f.edit("external after pass\n"));
    await s.turn();
    await s.turn(() => s.call("GitRead", { args: ["status"] }));
    assert.equal(await f.reviews(), 1, "an unattributed retained call is not a new qualifying call");
    assert.equal(s.sent.length, 1);
    await s.turn(async () => {
      await s.call("bash", { command: "fixture-update new-qualifying-call" });
      await f.edit("new implementation\n");
    });
    assert.equal(await f.reviews(), 2);
    await s.turn(() => f.edit("external after second pass\n"));
    assert.equal(await f.reviews(), 2);
    // Explicit manual review of the current workspace is unchanged.
    await s.command("review-now");
    assert.equal(await f.reviews(), 3);
    await s.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unchanged response to a passing transmission closes without another review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-pass-transmission-unchanged-"));
  const invocationCount = join(tmpdir(), `pi-review-gate-pass-unchanged-${process.pid}-${Date.now()}.txt`);

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "passing": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(invocationCount)},'1');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'final useful observation',guidance:'consider a later cleanup',findings:[]})))`],
      timeoutMs: 15000,
    }
    }
    },
review: { activeReviewers: [
        { source: "external", id: "passing" }
      ] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const followUps: string[] = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify() {},
      sendUserMessage(message: string) {
        followUps.push(message);
      },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "implement the change", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "implemented\n", "utf8");
    await triggerAgentEnd(hooks, { cwd: dir });
    const bundleDir = extractBundleDir(followUps[0] ?? "", 1);

    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "acknowledged the review without changing files" }],
    });

    assert.equal(await readFile(invocationCount, "utf8"), "1");
    assert.equal(followUps.length, 1);
    const finalExchange = JSON.parse(await readFile(
      join(bundleDir, "exchanges", "0002", "metadata.json"),
      "utf8",
    ));
    assert.equal(finalExchange.causedByReviewSequence, 1);
    assert.equal(finalExchange.reviewResponseMode, "observation");
    assert.match(
      await readFile(join(bundleDir, "exchanges", "0002", "assistant-summary.md"), "utf8"),
      /acknowledged the review without changing files/,
    );
    await trigger(hooks, "input", { cwd: dir, text: "next independent task", source: "user" });
    await assert.rejects(access(bundleDir), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(invocationCount, { force: true });
  }
});

test("/ask-reviewer pauses an active turn before invoking the reviewer and then steers the answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-ask-active-turn-"));
  const invocationMarker = join(dir, "reviewer-invoked.txt");

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
maxCorrectionCycles: 1,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          `require('node:fs').writeFileSync(${JSON.stringify(invocationMarker)},'invoked');`,
        "process.stdin.resume();let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>",
        "process.stdout.write(JSON.stringify(s.includes('paused at a stable boundary')",
        "?{verdict:'pass',summary:'reviewed the paused workspace',guidance:null,findings:[],error:null}",
        ":{verdict:'needs_changes',summary:'missing paused exchange',guidance:null,findings:[],error:null})));",
      ].join(""),
      ],
        timeoutMs: 15000,
      }
      }
      },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
    const userMessages: Array<{ message: string; options: unknown }> = [];
    let idle = true;
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
        commands.set(name, options.handler);
      },
      notify() {},
      sendUserMessage(message: string, options: unknown) {
        userMessages.push({ message, options });
      },
    };
    const ctx = {
      isIdle: () => idle,
      ui: { notify() {} },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    idle = false;
    await trigger(hooks, "before_agent_start", { cwd: dir });
    await writeFile(join(dir, "index.ts"), "changed before consultation\n", "utf8");

    const questionPromise = Promise.resolve(commands.get("ask-reviewer")?.("is this correct?", ctx));
    await waitForCondition(() => userMessages.length === 1);

    assert.deepEqual(userMessages[0]?.options, { deliverAs: "steer" });
    assert.match(userMessages[0]?.message ?? "", /Pause implementation at this steering boundary/);
    await assert.rejects(access(invocationMarker), /ENOENT/);

    await triggerAgentEnd(hooks, {
      cwd: dir,
      messages: [{ role: "assistant", content: "paused at a stable boundary" }],
    });
    idle = true;
    await questionPromise;

    assert.equal(await readFile(invocationMarker, "utf8"), "invoked");
    assert.equal(userMessages.length, 2);
    assert.deepEqual(userMessages[1]?.options, { deliverAs: "steer" });
    assert.match(userMessages[1]?.message ?? "", /Reviewer note from \/ask-reviewer:/);
    assert.match(userMessages[1]?.message ?? "", /reviewed the paused workspace/);
    assert.doesNotMatch(userMessages[1]?.message ?? "", /Review pass .* transmission/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provider-error agent_end followed by a successful retry keeps the original baseline until agent_settled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-retry-settlement-"));

  try {
    await writeFile(join(dir, "index.ts"), "before\n", "utf8");
    const invocationPath = join(dir, "review-invocations.txt");
    const promptPath = join(dir, "review-prompt.txt");
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
...indexTestConfig,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          "let input='';",
          "process.stdin.on('data',chunk=>input+=chunk);",
          "process.stdin.on('end',()=>{",
          `fs.writeFileSync(${JSON.stringify(promptPath)},input);`,
          "process.stdout.write(JSON.stringify({verdict:'pass',summary:'retry mutation reviewed against the original baseline',findings:[]}));",
          "});",
        ].join(""),
        ],
          timeoutMs: 15000,
        }
        }
        },
review: { activeReviewers: [
        { source: "external", id: "fake" }
      ] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const followUps: Array<{ message: string; options: unknown }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      notify(message: string) { notices.push(message); },
      sendUserMessage(message: string, options: unknown) { followUps.push({ message, options }); },
    };

    await activate(pi, testActivation());
    await trigger(hooks, "input", { cwd: dir, text: "change index", source: "user" });
    await trigger(hooks, "before_agent_start", { cwd: dir });

    // The first low-level run ends with a retryable provider error and no
    // file changes. Pi has not settled yet: it will automatically retry the
    // same turn, so neither the reviewer nor the window may be finalized.
    await trigger(hooks, "agent_end", {
      cwd: dir,
      messages: [{ role: "assistant", content: "", stopReason: "error", errorMessage: "overloaded" }],
    });
    await assert.rejects(access(invocationPath), /ENOENT/);

    // The retry makes the actual edit. Retries do not re-fire
    // before_agent_start, and no review may run between this agent_end and
    // agent_settled either — the workspace is still mutable until then.
    await trigger(hooks, "tool_call", { cwd: dir, toolName: "write", input: { path: join(dir, "index.ts") } });
    await writeFile(join(dir, "index.ts"), "after retry\n", "utf8");
    await trigger(hooks, "agent_end", {
      cwd: dir,
      messages: [{ role: "assistant", content: "applied the change after the provider recovered" }],
    });
    await assert.rejects(access(invocationPath), /ENOENT/);

    // Settlement is the boundary where the automatic reviewer may run, and it
    // must still see the diff against the pre-error baseline.
    await trigger(hooks, "agent_settled", { cwd: dir });

    assert.equal(await readFile(invocationPath, "utf8"), "1");
    const reviewerPrompt = await readFile(promptPath, "utf8");
    assert.match(reviewerPrompt, /User request context:/);
    assert.match(reviewerPrompt, /change index/);
    assert.match(reviewerPrompt, /-before/);
    assert.match(reviewerPrompt, /\+after retry/);
    assert.match(notices.join("\n"), /review gate: passed/);
    assert.equal(followUps.length, 1);
    assert.match(followUps[0]?.message ?? "", /Gate verdict: pass/);
    assert.match(followUps[0]?.message ?? "", /retry mutation reviewed against the original baseline/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("settings replace the mode prompt on the next run in the same conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-operating-mode-"));
  try {
    const configPath = join(dir, "config.json");
    await writeFile(configPath, JSON.stringify(indexTestConfig));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    let settings: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const session = createSessionRuntime("mode-session", join(dir, "session.jsonl"), dir, {
      reviewSettings: (handler) => { settings = handler; },
    });
    await activate(session.pi, testActivation());
    await trigger(session.hooks, "session_start", { cwd: dir }, session.ctx);
    const prompt = async () => {
      const results = await triggerResults(session.hooks, "before_agent_start", {
        cwd: dir, systemPrompt: "Shared safety and user append instructions.",
      }, session.ctx);
      return results.map((result) => (result as { systemPrompt?: string }).systemPrompt ?? "").join("\n");
    };
    const initial = await prompt();
    assert.match(initial, /# Orchestrator role/);
    assert.ok(settings);
    let status = "";
    for (const [label, mode, heading] of [
      ["Prefer execution", "execute", "# Execution posture"],
      ["Plan/research", "plan-research", "# Planning and research posture"],
      ["Prefer orchestration", "orchestrate", "# Orchestrator role"],
    ]) {
      let rootVisits = 0;
      await settings!("", { ...session.ctx, ui: {
        setStatus: (key: string, value: string) => { if (key === "review-gate-mode") status = value; },
        select: async (title: string, choices: string[]) => {
          if (title === "Review settings") return rootVisits++ === 0
            ? choices.find((choice) => choice.startsWith("Operating mode")) : "Save changes";
          if (title === "Operating mode") return choices.find((choice) => choice.startsWith(label!));
          throw new Error(`Unexpected menu: ${title}`);
        },
      } });
      const current = await prompt();
      assert.equal(status, `operating mode: ${label}`);
      assert.ok(current.includes(heading!));
      assert.match(current, /Shared safety and user append instructions/);
      for (const other of ["# Orchestrator role", "# Execution posture", "# Planning and research posture"]) {
        if (other !== heading) assert.ok(!current.includes(other));
      }
      assert.equal(JSON.parse(await readFile(configPath, "utf8")).operatingMode, mode);
    }
    assert.match(initial, /# Orchestrator role/, "previous run's prompt is unchanged");
    const saved = await readFile(configPath, "utf8");
    let cancelVisits = 0;
    await settings!("", { ...session.ctx, ui: {
      select: async (title: string, choices: string[]) => title === "Operating mode"
        ? choices.find((choice) => choice.startsWith("Prefer execution"))
        : cancelVisits++ === 0 ? choices.find((choice) => choice.startsWith("Operating mode")) : "Cancel",
    } });
    assert.equal(await prompt(), initial, "cancelling the staged mode preserves the current prompt");
    assert.equal(await readFile(configPath, "utf8"), saved);
    await trigger(session.hooks, "session_shutdown", {}, session.ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const toolOnly of [false, true]) for (const scenario of ["sibling-noop", "sibling-restore"] as const) {
  test(`Primary ${toolOnly ? "tool" : "snapshot"} same-pass ${scenario} compares each operation's own prestate`, async () => {
    const root = await mkdtemp(join(tmpdir(), "primary-operation-prestate-"));
    try {
      const f = await primaryToolPrerequisiteSession(root, toolOnly);
      const s = await f.open("startup");
      const path = join(f.ws, "index.ts");
      await s.turn(async () => {
        await s.call("write", { path });
        await f.edit("reviewed implementation\n");
        await s.result("write", { path });
      });
      assert.equal(await f.reviews(), 1, "the first implementation passed once");
      await s.respond(async () => {
        // First own operation is a no-op on the reviewed content.
        await s.call("write", { path });
        await s.result("write", { path });
        // Sibling drift to B after that operation's boundary.
        await f.edit("sibling drift\n");
        // Second own operation: no-op on B, or a genuine restore to A.
        await s.call("write", { path });
        if (scenario === "sibling-restore") await f.edit("reviewed implementation\n");
        await s.result("write", { path });
      });
      assert.equal(await f.reviews(), scenario === "sibling-noop" ? 1 : 2,
        scenario === "sibling-noop" ? "a completed no-op is not fresh captured activity" : "a genuine restore is");
      assert.equal(s.sent.length, scenario === "sibling-noop" ? 1 : 2, "exact reviewer transmissions");
      if (scenario === "sibling-noop") {
        assert.match(s.notices.join("\n"), POST_PASS_UNATTRIBUTED_WARNING);
        assert.doesNotMatch(s.notices.join("\n"), RETIRED_POST_PASS_WARNING_LANGUAGE);
      } else {
        assert.match(s.sent[1]!.message, /Gate verdict: pass/);
      }
      await s.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
