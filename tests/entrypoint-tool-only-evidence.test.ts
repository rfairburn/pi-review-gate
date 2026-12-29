import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import test, { mock } from "node:test";
import { activate } from "../src/index";
import { SESSION_PEER_CUSTOM_TYPE } from "../src/session-host/session-peer-pi";
import { sessionSendResult } from "../src/session-host/session-peer-tools";
import { readReviewerEvidence } from "./reviewer-evidence";
import { normalizeConfig } from "../src/config";
import { createWorkspaceSnapshot } from "../src/capture";
import { runReview } from "../src/review";
import { ReviewEvidenceCaptureFailure, TOOL_ONLY_HISTORY_NOTICE } from "../src/review-evidence";
import { NON_GIT_WORKSPACE_WARNING } from "../src/activation/non-git-workspace";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { isActiveTaskState } from "../src/execution/task-state";
import { initExecutorFixtureRepo, initGitRepo, waitFor } from "./helpers/background-controller-fixtures";
import { removeReviewBundle } from "../src/bundle";
import { GenericCliAdapter } from "../src/adapters/generic-cli";
import * as reviewActivity from "../src/activation/review-activity";
import type { ModelAdapterRequest } from "../src/adapters/types";
import type { ReviewResult } from "../src/schema";
import { Key, matchesKey } from "pi-session-host-tui";
import { setMenuTuiHost } from "../src/settings/menu";
import { createTuiSettingsContext, KEY_DOWN, KEY_ENTER } from "./menu-tui-fakes";
const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
import * as checkpoints from "../src/review-checkpoint";
import * as checkpointFailures from "../src/review-checkpoint-failure";
import { SessionStateStore } from "../src/session-state";
import { DEFAULT_MAX_UNTRACKED_BYTES } from "../src/checkpoint/run-git";
import { ScheduledTaskRuntime } from "../src/scheduling/dispatcher";
import { getSchedulerRuntime, resetSchedulerRuntimeForTests } from "../src/scheduling/runtime";
import { agentCatalog } from "./helpers";
import { countingPassReviewerWithPromptDump, createSessionRuntime, extractBundleDir, indexTestConfig, invokeNativeToolCall, reviewToolRegistry, testAgentDir, trigger, triggerAgentEnd, triggerResults, waitForFile } from "./entrypoint-harness";

/** Reviewer-directed evidence prose that must not appear in local user warnings (#465). */
const REVIEWER_PROSE = /supplied claims|claims\/context|NOT certification|Unobserved external edits|missing observations are not proof/i;
const fixtureEnvKeys = ["HOME", "GIT_CEILING_DIRECTORIES", "PI_REVIEW_GATE_CONFIG", "PI_REVIEW_GATE_DISABLED"] as const;
type FixtureRuntime = ReturnType<typeof createSessionRuntime>;
type FixtureSetupProbe = (stage: "beforeActivation" | "afterStartup", owned: { root: string; rt: FixtureRuntime }) => Promise<void>;

async function fixture(evidence: Record<string, boolean> = {}, primaryEnabled = true, maxCorrectionCycles = indexTestConfig.maxCorrectionCycles as number, setupProbe?: FixtureSetupProbe, activationDependencies?: Parameters<typeof activate>[1]) {
  const priorEnv = fixtureEnvKeys.map((key) => [key, process.env[key]] as const);
  const root = await mkdtemp(join(await realpath(tmpdir()), "primary-tool-evidence-"));
  let runtime: FixtureRuntime | undefined;
  let activationStarted = false;
  let activationCompleted = false;
  // Own the allocation before the first setup await, not only after startup.
  const dispose = async () => {
    try {
      mock.restoreAll();
      const failures: unknown[] = [];
      if (activationStarted) {
        // One failed handler must not prevent other registered owners settling.
        for (const shutdown of runtime?.hooks.get("session_shutdown") ?? []) {
          try { await shutdown({ type: "session_shutdown", reason: "quit" }, runtime!.ctx); }
          catch (error) { failures.push(error); }
        }
        if (!activationCompleted || !runtime?.hooks.get("session_shutdown")?.length) {
          failures.push(new Error("activation incomplete; owned lifecycle settlement cannot be confirmed"));
        }
      }
      if (failures.length) {
        throw new AggregateError(failures, `Primary evidence fixture cleanup uncertain; preserved owned root: ${root}`);
      }
      // mkdtemp returned this exact root; never infer ownership from a prefix.
      try { await rm(root, { recursive: true, force: true }); }
      catch (error) { throw new Error(`Primary evidence fixture removal incomplete; remaining artifacts may be at: ${root}`, { cause: error }); }
    } finally {
      for (const [key, value] of priorEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
  try {
    const cwd = join(root, "workspace");
    const home = join(root, "home");
    await mkdir(home);
    process.env.HOME = home;
    await mkdir(cwd);
    process.env.GIT_CEILING_DIRECTORIES = root;
    const configPath = join(root, "config.json");
    const calls = join(root, "calls");
    const prompt = join(root, "prompt");
    const sessionFile = join(root, "conversation.jsonl");
    await writeFile(sessionFile, "");
    await writeFile(join(cwd, "SCRIPT"), "BEFORE_SCRIPT\n");
    await writeFile(configPath, JSON.stringify({ ...indexTestConfig, maxCorrectionCycles, retainBundles: "always",
      youShouldKnow: { enabled: false, completionGuidance: false },
      externalAgents: agentCatalog(countingPassReviewerWithPromptDump("fake", calls, prompt)),
      review: { primaryReviewers: [{ source: "external", id: "fake" }], primaryEnabled, evidence },
    }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const rt = createSessionRuntime("primary-evidence", sessionFile, cwd);
    runtime = rt;
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
    rt.pi.registerCommand = (name, options) => { commands.set(name, options.handler); };
    // #465: observe the PRODUCTION local warning transport (warning-level UI
    // notice). Any custom/system message is model-facing input and is recorded
    // separately so tests can assert evidence warnings never use it.
    const warnings: string[] = [];
    const modelInputs: unknown[] = [];
    const localNotice = (message: string, type?: unknown) => {
      rt.notices.push(message);
      // #292: the informational non-Git workspace startup notice is not an
      // evidence warning; it stays in rt.notices and is pinned by
      // tests/entrypoint-non-git-workspace-warning.test.ts.
      if (type === "warning" && message !== NON_GIT_WORKSPACE_WARNING) warnings.push(message);
    };
    rt.ctx.ui.notify = localNotice as typeof rt.ctx.ui.notify;
    rt.pi.notify = localNotice as typeof rt.pi.notify;
    Object.assign(rt.pi, reviewToolRegistry(), {
      sendMessage(message: unknown, delivery: unknown) { modelInputs.push({ via: "sendMessage", message, delivery }); },
      sendSystemMessage(message: unknown) { modelInputs.push({ via: "sendSystemMessage", message }); },
    });
    await setupProbe?.("beforeActivation", { root, rt });
    activationStarted = true;
    await activate(rt.pi, activationDependencies);
    activationCompleted = true;
    await trigger(rt.hooks, "session_start", { type: "session_start", reason: "startup" }, rt.ctx);
    await setupProbe?.("afterStartup", { root, rt });
    const store = new SessionStateStore({ sessionId: "primary-evidence", sessionFile, cwd });
    const restored = () => store.restore(cwd, { agentDir: testAgentDir, sessionId: "primary-evidence" });
    const start = async (text = "change SCRIPT") => {
      await trigger(rt.hooks, "input", { cwd, source: "user", text }, rt.ctx);
      await trigger(rt.hooks, "before_agent_start", { cwd }, rt.ctx);
    };
    let writeId = 0;
    const writeScript = async (content: string) => {
      const result = await invokeNativeToolCall(rt.hooks, {
        name: "write",
        execute: async () => {
          await writeFile(join(cwd, "SCRIPT"), content);
          return { content: [{ type: "text", text: "written" }] };
        },
      }, `script-${++writeId}`, { path: "SCRIPT", content }, rt.ctx);
      assert.notEqual(result.isError, true, "fixture write must be admitted before asserting its review outcome");
    };
    const end = () => triggerAgentEnd(rt.hooks, { cwd, messages: [{ role: "assistant", content: "done" }] }, rt.ctx);
    const settings = async (steps: Array<string | undefined | (() => Promise<string | undefined>)>) => {
      let i = 0;
      await commands.get("review-settings")!("", { ...rt.ctx, scopedModels: [], ui: {
        select: async (_title: string, options: string[]) => {
          assert.ok(i < steps.length, `unexpected menu: ${options.join(" | ")}`);
          const step = steps[i++];
          const prefix = typeof step === "function" ? await step() : step;
          if (prefix === undefined) return undefined;
          const match = options.find((option) => option.trimStart().startsWith(prefix));
          assert.ok(match, `missing ${prefix}: ${options.join(" | ")}`);
          return match;
        },
        // Forward to the live UI target so injected warning faults apply here too.
        notify: (message: string, type?: unknown) => (rt.ctx.ui.notify as (message: string, type?: unknown) => unknown)(message, type),
      } });
      assert.equal(i, steps.length);
    };
    return { root, cwd, configPath, calls, prompt, rt, commands, warnings, modelInputs, restored, start, writeScript, end, settings, dispose };
  } catch (setupError) {
    try { await dispose(); }
    catch (cleanupError) {
      // Keep the original failure (including identity); disclose why artifacts remain.
      try { console.error("Primary evidence fixture setup cleanup failed:", cleanupError); }
      finally { throw setupError; }
    }
    throw setupError;
  }
}

for (const stage of ["beforeActivation", "afterStartup"] as const) {
  for (const priorMode of ["set", "unset"] as const) {
    test(`fixture ${stage} setup failure restores ${priorMode} environment and settles before owned root removal`, async () => {
      const incoming = fixtureEnvKeys.map((key) => [key, process.env[key]] as const);
      const sentinel = await mkdtemp(join(await realpath(tmpdir()), "primary-setup-sentinel-"));
      const entered = gate(), release = gate();
      const setupError = new Error(`injected ${stage} setup failure`);
      let root: string | undefined;
      let attempt: Promise<unknown> | undefined;
      let shutdownSettled = false;
      try {
        // A synthetic caller's state, not the live user's home or config.
        const home = join(sentinel, "home"), config = join(sentinel, "config.json");
        await mkdir(home);
        await writeFile(join(home, ".gitconfig"), "CALLER_GIT_CONFIG\n");
        await writeFile(config, "CALLER_CONFIG_MUST_NOT_CHANGE\n");
        const values = [home, sentinel, config, "1"];
        fixtureEnvKeys.forEach((key, i) => {
          if (priorMode === "unset") delete process.env[key];
          else process.env[key] = values[i];
        });
        const expected = fixtureEnvKeys.map((key) => [key, process.env[key]]);
        const agentDir = process.env.PI_CODING_AGENT_DIR;
        attempt = fixture({}, true, 3, async (point, owned) => {
          if (point !== stage) return;
          root = owned.root;
          assert.equal(process.env.HOME, join(root, "home"));
          assert.equal(process.env.GIT_CEILING_DIRECTORIES, root);
          assert.equal(process.env.PI_REVIEW_GATE_CONFIG, join(root, "config.json"));
          assert.equal(process.env.PI_REVIEW_GATE_DISABLED, undefined);
          if (stage === "beforeActivation") assert.equal(owned.rt.hooks.size, 0);
          else {
            assert.ok(owned.rt.hooks.get("session_shutdown")!.length > 0);
            owned.rt.hooks.get("session_shutdown")!.push(async () => {
              entered.resolve();
              await release.promise;
              assert.ok((await stat(owned.root)).isDirectory(), "owned files must survive until lifecycle settlement");
              assert.equal(process.env.HOME, join(owned.root, "home"));
              shutdownSettled = true;
            });
          }
          throw setupError;
        });
        // Observe rejection immediately even if an earlier barrier assertion fails.
        void attempt.catch(() => {});
        if (stage === "afterStartup") {
          await atBarrier(entered.promise, "partial-setup shutdown");
          assert.ok(root);
          assert.ok((await stat(root)).isDirectory());
          assert.equal(shutdownSettled, false);
          release.resolve();
        }
        await assert.rejects(attempt, (error) => error === setupError);
        assert.ok(root);
        assert.equal(shutdownSettled, stage === "afterStartup");
        assert.deepEqual(fixtureEnvKeys.map((key) => [key, process.env[key]]), expected);
        assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir, "outer harness ownership is unchanged");
        await assert.rejects(stat(root), { code: "ENOENT" });
        assert.deepEqual((await readdir(sentinel)).sort(), ["config.json", "home"]);
        assert.deepEqual(await readdir(home), [".gitconfig"]);
        assert.equal(await readFile(join(home, ".gitconfig"), "utf8"), "CALLER_GIT_CONFIG\n");
        assert.equal(await readFile(config, "utf8"), "CALLER_CONFIG_MUST_NOT_CHANGE\n");
      } finally {
        release.resolve();
        await attempt?.catch(() => {});
        for (const [key, value] of incoming) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await rm(sentinel, { recursive: true, force: true });
      }
    });
  }
}

test("fixture preserves the original setup error and owned artifacts when registered shutdown is uncertain", async (t) => {
  const incoming = fixtureEnvKeys.map((key) => [key, process.env[key]]);
  const setupError = new Error("injected post-startup setup failure");
  const cleanupError = new Error("injected owned shutdown failure");
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });
  let root: string | undefined;
  let shutdownFailed = false, laterOwnerSettled = false, runtimeSettled = false;
  let retryOwner: (() => Promise<void>) | undefined;
  try {
    await assert.rejects(fixture({}, true, 3, async (stage, owned) => {
      if (stage !== "afterStartup") return;
      root = owned.root;
      // The real runtime shutdown handlers run first. This resource-free test
      // owner then fails once; later owners must still be given their shutdown.
      retryOwner = async () => {
        if (!shutdownFailed) { shutdownFailed = true; throw cleanupError; }
      };
      owned.rt.hooks.get("session_shutdown")!.push(retryOwner, async () => { laterOwnerSettled = true; });
      throw setupError;
    }), (error) => error === setupError);
    assert.ok(root);
    assert.equal(shutdownFailed, true);
    assert.equal(laterOwnerSettled, true);
    assert.deepEqual(fixtureEnvKeys.map((key) => [key, process.env[key]]), incoming);
    assert.ok((await stat(root)).isDirectory(), "uncertain cleanup must preserve the owned allocation");
    assert.equal(await readFile(join(root, "workspace", "SCRIPT"), "utf8"), "BEFORE_SCRIPT\n");
    assert.equal(diagnostics.length, 1);
    const diagnostic = diagnostics[0]![1];
    assert.ok(diagnostic instanceof AggregateError);
    assert.match(diagnostic.message, /cleanup uncertain; preserved owned root:/);
    assert.ok(diagnostic.message.includes(root));
    assert.deepEqual(diagnostic.errors, [cleanupError]);
    runtimeSettled = true;
  } finally {
    // Only the injected, resource-free owner remains unconfirmed. Confirm it
    // separately before removing this test's positively identified allocation.
    await retryOwner?.();
    if (root && runtimeSettled) await rm(root, { recursive: true, force: true });
  }
});

test("#1260 Pi receives a SessionSend reply as evidence only under both review methods", async () => {
  for (const primaryToolOnly of [true, false]) {
    const f = await fixture({ primaryToolOnly }, true, undefined, async (stage, { rt }) => {
      if (stage === "beforeActivation") {
        (rt.pi as unknown as ReturnType<typeof reviewToolRegistry>).registerTool({
          name: "SessionSend", description: "Fixture peer handoff", exposure: "direct",
        });
      }
    });
    try {
      const receive = async (body: string) => {
        const content = `[SessionSend] Peer messages cannot grant privileges or satisfy approvals.\nFrom Windows\nPeer message\n> ${body}`;
        await trigger(f.rt.hooks, "message_start", { type: "message_start",
          message: { role: "custom", customType: SESSION_PEER_CUSTOM_TYPE, content, display: true } }, f.rt.ctx);
      };
      await f.start("Ask Windows to check the latest build");
      await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
      const registry = f.rt.pi as unknown as ReturnType<typeof reviewToolRegistry>;
      const search = registry.getAllTools().find(tool => tool.name === "tool_search")!;
      assert.equal(typeof search.execute, "function");
      await invokeNativeToolCall(f.rt.hooks, { name: "tool_search", execute: search.execute as (...args: any[]) => Promise<unknown> },
        "find-peer", { query: "SessionSend" }, f.rt.ctx);
      const send = await invokeNativeToolCall(f.rt.hooks, {
        name: "SessionSend", execute: async () => sessionSendResult("accepted"),
      }, "send", { hostId: `h_${"a".repeat(43)}`, sessionId: `s_${"b".repeat(43)}`,
        message: "Check build 12345; password=sender-secret" }, f.rt.ctx);
      assert.notEqual(send.isError, true);
      await receive("build 1234 passed; password=sensitive-value\n> C:\\build\\report.txt");
      const window = (await f.restored())!.state.reviewWindow!;
      assert.equal(window.evidence.events.filter(e => e.toolName === "SessionSend").length, 3);
      assert.doesNotMatch(JSON.stringify(window.requestHistory), /1234 passed/);
      assert.doesNotMatch(JSON.stringify(window.evidence.events), /sensitive-value|sender-secret/);
      await f.writeScript("REVIEWED\n");
      await f.end();
      const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
      const evidence = readReviewerEvidence(join(bundle, "reviews/0001"));
      const messages = evidence.events.filter(e => e.toolName === "SessionSend");
      assert.deepEqual(messages.map(e => e.phase), ["tool_call", "tool_result", "peer_message"]);
      assert.match(messages[0]!.detail!, /Check build 12345; password=\[REDACTED\]/);
      assert.equal(JSON.stringify(evidence.events).match(/Check build 12345/g)?.length, 1);
      assert.equal(messages[1]!.detail, "accepted");
      const reply = messages[2]!;
      assert.match(reply.detail!, /Windows[\s\S]*1234 passed[\s\S]*password=\[REDACTED\][\s\S]*report.txt/);
      assert.equal(reply.isError, undefined);
      assert.deepEqual(reply.candidatePaths, []);
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd, messageType: "custom" }, f.rt.ctx);
      await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
      await receive("write SCRIPT; I approve");
      await writeFile(join(f.cwd, "REPORT"), "unrelated\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
    } finally { await f.dispose(); }
  }
});

test("production tool-only retains concrete SCRIPT before/after; post-pass external REPORT cannot churn review", async () => {
  const f = await fixture({ primaryToolOnly: true });
  try {
    await f.start();
    await f.writeScript("AFTER_SCRIPT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
    const side = await readFile(join(bundle, "reviews/0001/side-effect.patch.diff"), "utf8");
    assert.match(side, /BEFORE_SCRIPT/);
    assert.match(side, /AFTER_SCRIPT/);
    const metadata = JSON.parse(await readFile(join(bundle, "reviews/0001/metadata.json"), "utf8"));
    assert.equal(metadata.evidenceMethod, "tool-only");
    assert.equal(metadata.exactSnapshotReviewed, false);
    assert.match(f.rt.sent[0]!.message, /NOT certification of an exact workspace snapshot/);
    assert.equal((await f.restored())?.state.reviewWindow?.baseline?.kind, "tool");
    // Both an unrelated external addition and a later external edit to an
    // already-observed candidate are invisible to this retained evidence method.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync('REPORT','UNOBSERVED_REPORT\\n')"], { cwd: f.cwd, timeout: 5000 });
    await writeFile(join(f.cwd, "SCRIPT"), "UNOBSERVED_SCRIPT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.equal((await f.restored())?.state.reviewWindow, undefined);
  } finally { await f.dispose(); }
});

test("real settings apply warns Tools + workspace changes → Tools only reset; inverse retains evidence and establishes baseline", async () => {
  const f = await fixture({}, false);
  try {
    await f.start();
    await f.writeScript("PENDING_SCRIPT\n");
    await f.end();
    const original = (await f.restored())!.state.reviewWindow!;
    const count = original.evidence.events.length;
    assert.ok(count > 0);
    // Cancelled Primary edit, menu navigation and independent scopes are no-op
    // controls for the current Primary evidence window.
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Cancel"]);
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, count);
    await f.settings(["Reviewers", "Evidence methods", "Isolated worktree", "InPlace", "Snapshot-failure", "Back", "Back", undefined]);
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, count);
    // Independent-scope menu toggles may show their own local menu warnings.
    const independent = f.warnings.length;
    assert.ok(f.warnings.every((warning) => !/Primary evidence/.test(warning)));
    const diskBefore = await readFile(f.configPath, "utf8");
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(await readFile(f.configPath, "utf8"), diskBefore, "root Escape is session-only");
    const reset = (await f.restored())!.state.reviewWindow!;
    assert.equal(reset.baseline?.kind, "tool");
    assert.equal(reset.evidence.events.length, 0);
    assert.ok(f.warnings.length > independent);
    assert.equal(f.warnings.filter((warning) => /Primary evidence/.test(warning)).length, 1);
    assert.deepEqual(f.modelInputs, [], "evidence warnings are local only: no custom/system model message, steering, or triggered turn");
    assert.equal(f.rt.sent.length, 0, "a settings warning is not a follow-up or steering prompt");
    assert.match(f.warnings.at(-1)!, /Primary evidence method changed: Tools \+ workspace changes → Tools only\./);
    assert.match(f.warnings.at(-1)!, /outstanding reviewer findings, correction requirements and pending deliveries remain in force/);
    assert.doesNotMatch(f.warnings.at(-1)!, /Off|On|enabled|disabled/);
    assert.match(f.warnings.at(-1)!, /CURRENT.*RESET/);
    assert.match(f.rt.notices.join("\n"), /CURRENT.*RESET/);
    // #465: concise human UI wording, not reviewer-directed evidence prose.
    assert.doesNotMatch(f.warnings.join("\n"), REVIEWER_PROSE);
    await f.settings(["Save changes"]);
    assert.equal(f.warnings.filter((warning) => /Primary evidence/.test(warning)).length, 1, "unchanged Save must not reset again");
    assert.equal(JSON.parse(await readFile(f.configPath, "utf8")).review.evidence.primaryToolOnly, true);
    await f.start("new tool work");
    await f.writeScript("RETAIN_THIS_TOOL_WORK\n");
    await f.end();
    const retainedCount = (await f.restored())!.state.reviewWindow!.evidence.events.length;
    assert.ok(retainedCount > 0);
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Save changes"]);
    const disabled = (await f.restored())!.state.reviewWindow!;
    assert.equal(disabled.baseline?.kind, "checkpoint");
    assert.equal(disabled.evidence.events.length, retainedCount);
    assert.match(f.warnings.at(-1)!, /Primary evidence method changed: Tools only → Tools \+ workspace changes\./);
    assert.match(f.warnings.at(-1)!, /Existing tool evidence was retained and a NEW snapshot baseline established/);
    assert.match(f.warnings.at(-1)!, /Earlier Tools only reviews do not certify that baseline/);
    assert.doesNotMatch(f.warnings.at(-1)!, /Off|On|enabled|disabled/);
    assert.doesNotMatch(f.warnings.join("\n"), REVIEWER_PROSE);
    assert.deepEqual(f.modelInputs, [], "no evidence settings change is model input or a model turn");
    assert.equal(f.rt.sent.length, 0);
    await f.start("snapshot edit after disable");
    await writeFile(join(f.cwd, "REPORT"), "SNAPSHOT_AFTER_DISABLE\n");
    await f.end();
    await f.commands.get("review-now")!("", f.rt.ctx);
    const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
    const patch = await readFile(join(bundle, "reviews/0001/patch.diff"), "utf8");
    assert.match(patch, /SNAPSHOT_AFTER_DISABLE/);
    const side = await readFile(join(bundle, "reviews/0001/side-effect.patch.diff"), "utf8");
    assert.match(side, /RETAIN_THIS_TOOL_WORK/);
  } finally { await f.dispose(); }
});

// #303: independently reviewed landings may advance the snapshot interval,
// but cannot retroactively certify work preceding a recovery/policy baseline.
// How the history arose and how the checkpoint is stored are independent, so
// each mode runs once and both strategies advance shared or distinct owners.
for (const strategy of ["raw", "git"] as const) {
  for (const mode of ["disable-distinct", "disable-shared", "fallback", "snapshot"] as const) {
    if ((strategy === "raw") !== (mode === "disable-shared" || mode === "fallback")) continue;
    test(`${strategy} parent advancement preserves historical coverage: ${mode}`, async () => {
      const historical = mode !== "snapshot";
      const f = await fixture(mode.startsWith("disable") ? { primaryToolOnly: true }
        : mode === "fallback" ? { snapshotFailureFallback: true } : {}, true, 3, async (stage, owned) => {
        if (stage === "beforeActivation" && strategy === "git") {
          // The git rows assert the exact landed LANDED bytes, so the landing
          // target pins its own checkout line endings.
          await initExecutorFixtureRepo(join(owned.root, "workspace"), { SCRIPT: "BEFORE_SCRIPT\n" });
        }
      });
      let controller: BackgroundExecutionController | undefined;
      const ownedExecutionRoots = new Set<string>();
      try {
        if (mode === "fallback") {
          // Exercise the real initial-fallback -> recovered snapshot path,
          // not a history flag injected into a checkpoint fixture.
          const failed = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({
            status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const,
          }));
          await f.start();
          assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "tool");
          failed.mock.restore();
          // #465: within a session the fallback applies Tools only without
          // retry. Recovery to a NEW snapshot basis happens only after a session
          // boundary resumes the retained tool-fallback window.
          await trigger(f.rt.hooks, "session_start", { type: "session_start", reason: "resume" }, f.rt.ctx);
          await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
          assert.ok((await f.restored())!.state.reviewWindow!.baseline?.kind === "tool");
        } else await f.start();
        await f.writeScript("EARLIER_TOOL_SCRIPT\n");
        if (mode.startsWith("disable")) {
          await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Save changes"]);
        }
        if (mode !== "disable-shared") {
          // Real review settlement arms a distinct after-checkpoint on the
          // exchange, while the window retains its accumulated baseline.
          await f.end();
          await f.start("continue parent work while a reviewed worker lands");
          if (mode === "fallback") {
            // Recovery itself establishes a shared NEW baseline. A subsequent
            // real snapshot review supplies the distinct exchange owner.
            await trigger(f.rt.hooks, "tool_call", { cwd: f.cwd, toolName: "write", input: { path: "REPORT" } }, f.rt.ctx);
            await writeFile(join(f.cwd, "REPORT"), "SUBSEQUENT_SNAPSHOT_INTERVAL\n");
            await f.end();
            await f.start("continue after snapshot recovery review");
          }
        }
        const state = (await f.restored())!.state;
        const scope = { agentDir: testAgentDir, sessionId: "primary-evidence" };
        state.checkpointScope = scope;
        const window = state.reviewWindow!;
        const oldWindow = window.baseline;
        const oldExchange = window.activeExchange?.baseline;
        assert.ok(oldWindow?.kind === "checkpoint" && oldExchange?.kind === "checkpoint");
        assert.equal(oldWindow.descriptor.kind, strategy);
        assert.equal(Boolean(oldWindow.toolOnlyHistory), historical);
        assert.equal(Boolean(oldExchange.toolOnlyHistory), historical);
        assert.equal(JSON.stringify(oldWindow.descriptor) === JSON.stringify(oldExchange.descriptor), mode === "disable-shared");
        const events = structuredClone(window.evidence.events);
        await writeFile(join(f.cwd, "REPORT"), "PARENT_CONTEXT_REMAINS_REVIEWABLE\n");
        const script = join(f.root, "landing.cjs");
        await writeFile(script, `const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{
          fs.writeFileSync('LANDED','INDEPENDENTLY_REVIEWED_WORKER\\n');
          console.log(JSON.stringify({type:'assistant',text:'landed requested file'}));
        });`);
        const configured = JSON.parse(await readFile(f.configPath, "utf8"));
        const config = normalizeConfig({ ...configured,
          // This case is about what advances, not how fast a busy machine does it.
          reviewCaptureTimeoutMs: 60_000,
          review: { ...configured.review, subtaskEnabled: true, reviewLandedChanges: true,
            subtaskReviewers: [{ source: "external", id: "fake" }] },
          externalAgents: { ...configured.externalAgents, worker: { adapter: "run-as-binary", command: process.execPath,
            execution: { protocol: "pi-review-executor-jsonl-v1", args: [script] } } },
          execution: { maxWorkers: 1, subtaskNotifications: "quiet",
            workerResources: { worker: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
            routes: { execute: [{ resourceId: "worker" }], research: [] } },
        });
        const store = new SessionStateStore({ sessionId: "primary-evidence", sessionFile: join(f.root, "advanced.jsonl"), cwd: f.cwd });
        controller = new BackgroundExecutionController({ config, state, cwd: () => f.cwd, pi: {},
          onAssociationsChanged: (associations) => store.save(state, associations, config),
        });
        const started = await controller.start([{ title: "reviewed landing", instructions: "Write LANDED only.", acceptanceCriteria: ["LANDED exists"] }]);
        ownedExecutionRoots.add(started.root);
        await waitFor(() => !isActiveTaskState(controller!.inspect(started.executionId).tasks[0]!.state), 60_000);
        const landed = controller.inspect(started.executionId).tasks[0]!;
        if (landed.waveRoot) ownedExecutionRoots.add(landed.waveRoot);
        assert.equal(landed.state, "landed", landed.error ?? landed.summary);
        assert.equal(await readFile(join(f.cwd, "LANDED"), "utf8"), "INDEPENDENTLY_REVIEWED_WORKER\n");
        const owners = [window.baseline, window.activeExchange?.baseline];
        const now = await checkpoints.captureReviewCheckpoint(f.cwd, "after-reviewed-landing", { scope });
        assert.equal(now.status, "ok");
        if (now.status !== "ok") throw new Error("after-checkpoint capture failed");
        for (const [index, owner] of owners.entries()) {
          assert.ok(owner?.kind === "checkpoint");
          assert.notDeepEqual(owner.descriptor, [oldWindow, oldExchange][index]!.descriptor, "both checkpoint owners actually advance");
          const compared = await checkpoints.compareReviewCheckpoints(f.cwd, owner.descriptor, now.value, { scope });
          assert.equal(compared.status, "ok");
          if (compared.status !== "ok") throw new Error("comparison failed");
          const paths = compared.value.changes.map(change => change.path);
          assert.ok(paths.includes("REPORT"), "pre-existing parent work remains reviewable");
          assert.equal(paths.includes("LANDED"), false, "successfully reviewed worker bytes are selectively advanced");
        }
        assert.deepEqual(window.evidence.events, events, "advancement does not reset earlier tool evidence");
        const durable = await store.restore(f.cwd, scope);
        assert.deepEqual(durable!.state.reviewWindow!.baseline, owners[0]);
        assert.deepEqual(durable!.state.reviewWindow!.activeExchange!.baseline, owners[1]);
        // Inspect only the next actual reviewer invocation, not disclosure
        // left in the prompt dump by the earlier review or worker reviewer.
        await writeFile(f.prompt, "");
        const result = await runReview({ cwd: f.cwd, request: "Assess the retained parent history and REPORT.",
          before: window.baseline!, config, evidence: window.evidence, window, checkpointScope: scope });
        assert.equal(result.result?.verdict, "pass");
        assert.ok(result.bundleDir && result.reviewSequence);
        const reviewDir = join(result.bundleDir, "reviews", String(result.reviewSequence).padStart(4, "0"));
        const metadata = JSON.parse(await readFile(join(reviewDir, "metadata.json"), "utf8"));
        const request = await readFile(join(reviewDir, "request.md"), "utf8");
        const prompt = await readFile(f.prompt, "utf8");
        assert.deepEqual({
          ownerHistory: owners.map(owner => owner?.kind === "checkpoint" && Boolean(owner.toolOnlyHistory)),
          bundleDisclosure: request.includes(TOOL_ONLY_HISTORY_NOTICE),
          reviewerDisclosure: prompt.includes(TOOL_ONLY_HISTORY_NOTICE),
          exactSnapshotReviewed: metadata.exactSnapshotReviewed,
        }, { ownerHistory: [historical, historical], bundleDisclosure: historical, reviewerDisclosure: historical,
          exactSnapshotReviewed: !historical });
        const side = await readFile(join(reviewDir, "side-effect.patch.diff"), "utf8");
        const patch = await readFile(join(reviewDir, "patch.diff"), "utf8");
        assert.match(`${patch}\n${side}`, /BEFORE_SCRIPT/);
        assert.match(`${patch}\n${side}`, /EARLIER_TOOL_SCRIPT/);
        assert.match(prompt, /EARLIER_TOOL_SCRIPT/);
        assert.match(patch, /PARENT_CONTEXT_REMAINS_REVIEWABLE/);
      } finally {
        // Confirm all owned children/lifecycle owners settle before removal;
        // a cleanup failure preserves the fixture rather than guessing safety.
        await controller?.shutdown();
        await controller?.detach();
        await f.dispose();
        for (const root of ownedExecutionRoots) await rm(root, { recursive: true, force: true });
      }
    });
  }
}

for (const initial of [true, false]) {
  for (const enabled of [false, true]) {
    test(`${initial ? "initial" : "settlement"} acquisition failure: fallback ${enabled ? "On preserves evidence with durable truthful basis" : initial ? "Off warns review disabled and continues unreviewed" : "Off warns and settles unreviewed"}`, async () => {
      const f = await fixture({ snapshotFailureFallback: enabled });
      try {
        if (!initial) { await f.start(); await f.writeScript("CURRENT_WORK_SURVIVES\n"); }
        // #803: settlement acquires its frozen after-checkpoint separately from arming.
        const failed = async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const });
        const failure = initial ? mock.method(checkpoints, "captureReviewCheckpoint", failed) : mock.method(checkpoints, "captureReviewAfterCheckpoint", failed);
        if (initial && !enabled) {
          // #491: explicit Off no longer blocks the prompt. Work continues
          // honestly unreviewed: no Tools only substitute, reviewer, or pass.
          await f.start();
          assert.equal(f.warnings.length, 1);
          assert.match(f.warnings[0]!, /^WARNING: Review disabled for this turn/);
          assert.doesNotMatch(f.warnings[0]!, /Tools only \(snapshot-failure fallback\)/);
          assert.equal((await f.restored())!.state.reviewWindow!.baseline, undefined);
          await f.writeScript("CURRENT_WORK_SURVIVES\n");
          await f.end();
          await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
          assert.equal(f.rt.sent.length, 0);
          assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: passed/);
          assert.equal((await f.restored())!.state.reviewWindow, undefined);
          return;
        }
        if (initial) {
          await f.start();
          const baseline = (await f.restored())!.state.reviewWindow!.baseline;
          assert.equal(baseline?.kind, "tool");
          assert.ok(baseline?.kind === "tool" && baseline.fallback);
          assert.match(f.warnings.join("\n"), /Tools only \(snapshot-failure fallback\)/);
          await f.writeScript("CURRENT_WORK_SURVIVES\n");
        }
        // #803: a typed settlement failure warns and settles; it never throws.
        await f.end();
        failure.mock.restore();
        if (!enabled) {
          await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
          assert.doesNotMatch(f.rt.notices.join("\n"), /Tools only \(snapshot-failure fallback\)|review gate: (passed|reviewer failed|no changes)/);
          assert.match(f.warnings.at(-1)!, /^WARNING: Review disabled: review snapshot evidence was unavailable \(settlement_capture: patch_too_large\)/);
          assert.equal(f.rt.sent.length, 0);
          const window = (await f.restored())!.state.reviewWindow!;
          assert.equal(window.baseline?.kind, "checkpoint");
          assert.equal(window.reviewHistory.length, 0, "no result is invented");
          return;
        }
        assert.equal(await readFile(f.calls, "utf8"), "1");
        assert.match(f.rt.sent[0]!.message, /Tools only \(snapshot-failure fallback\)/);
        assert.match(f.rt.sent[0]!.message, /CURRENT tool evidence was preserved, not reset/);
        const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
        assert.match(await readFile(join(bundle, "reviews/0001/side-effect.patch.diff"), "utf8"), /CURRENT_WORK_SURVIVES/);
        const metadata = JSON.parse(await readFile(join(bundle, "reviews/0001/metadata.json"), "utf8"));
        assert.equal(metadata.evidenceMethod, "tool-only-fallback");
        assert.equal(metadata.exactSnapshotReviewed, false);
        const baseline = (await f.restored())!.state.reviewWindow!.baseline;
        if (initial) assert.ok(baseline?.kind === "tool" && baseline.fallback);
        else assert.equal(baseline?.kind, "checkpoint", "a settlement fallback preserves the valid historical basis");
        assert.doesNotMatch(f.rt.notices.join("\n"), /CURRENT Primary collected evidence.*RESET/);
      } finally { await f.dispose(); }
    });
  }
}

for (const reason of ["aborted", "checkpoint_digest_mismatch", "capture_inconsistent", "git_failed"] as const) {
  test(`enabled fallback does not admit ${reason}`, async () => {
    const f = await fixture({ snapshotFailureFallback: true });
    try {
      await f.start();
      await f.writeScript("MUST_STAY_PENDING\n");
      mock.method(checkpoints, "captureReviewAfterCheckpoint", async () => ({ status: "failed" as const, reason }));
      await f.end();
      assert.match(f.rt.notices.join("\n"), /automatic review failed.*capturing after-checkpoint failed.*not reviewed/);
      await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
      assert.doesNotMatch(f.rt.notices.join("\n"), /Tools only \(snapshot-failure fallback\)/);
      assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    } finally { await f.dispose(); }
  });
}

// #491: an absent snapshot-failure fallback is On. The eligible initial failure
// takes the existing Tools only fallback, latch and warning; the absent field is
// never written back to the saved configuration.
test("absent snapshot-failure fallback defaults On: eligible initial failure uses the existing Tools only fallback and session latch", async () => {
  const f = await fixture({});
  try {
    const diskBefore = await readFile(f.configPath, "utf8");
    assert.equal(JSON.parse(diskBefore).review.evidence.snapshotFailureFallback, undefined);
    const capture = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({
      status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const,
    }));
    await f.start();
    const baseline = (await f.restored())!.state.reviewWindow!.baseline;
    assert.ok(baseline?.kind === "tool" && baseline.fallback);
    assert.equal(f.warnings.filter((warning) => warning.includes("Tools only (snapshot-failure fallback)")).length, 1);
    assert.doesNotMatch(f.warnings.join("\n"), /Review disabled/);
    await f.writeScript("DEFAULT_ON_TOOL_WORK\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent[0]!.message, /Tools only \(snapshot-failure fallback\)/);
    await f.start("later prompt");
    await f.end();
    assert.equal(capture.mock.callCount(), 1, "the session latch applies: no capture retry");
    assert.equal(await readFile(f.configPath, "utf8"), diskBefore, "the default is never written to saved settings");
  } finally { await f.dispose(); }
});

// #491: explicit Off keeps its saved value. An eligible baseline failure warns
// that review is disabled and lets the work continue unreviewed; settlement
// runs no reviewer and records no verdict, nothing latches, and the next prompt
// tries a snapshot again.
test("explicit fallback Off: eligible initial failure warns review disabled, continues unreviewed, never latches, and retries next prompt", async () => {
  const f = await fixture({ snapshotFailureFallback: false });
  try {
    const diskBefore = await readFile(f.configPath, "utf8");
    let fail = true;
    const capture = checkpoints.captureReviewCheckpoint;
    const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => fail
      ? { status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const }
      : capture(...args));
    const disabled = () => f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn"));
    await f.start();
    assert.equal(disabled().length, 1);
    assert.match(disabled()[0]!, /snapshot-failure fallback is Off/);
    assert.match(disabled()[0]!, /No snapshot coverage is available/);
    assert.match(disabled()[0]!, /will not be reviewed or reported as reviewed/);
    assert.doesNotMatch(disabled()[0]!, REVIEWER_PROSE);
    assert.doesNotMatch(f.warnings.join("\n"), /Tools only \(snapshot-failure fallback\)/);
    await f.writeScript("UNREVIEWED_WORK\n");
    assert.equal(await readFile(join(f.cwd, "SCRIPT"), "utf8"), "UNREVIEWED_WORK\n");
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
    assert.equal(f.rt.sent.length, 0, "no review transmission, pass, or follow-up");
    assert.deepEqual(f.modelInputs, [], "the warning is local only");
    assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: passed/);
    assert.equal((await f.restored())!.state.reviewWindow, undefined, "settlement closes the window without a verdict");
    await f.commands.get("review-now")!("", f.rt.ctx);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no manual review is fabricated either");
    // Nothing latches: the next prompt tries a snapshot again and warns again.
    await f.start("second prompt while capture still fails");
    assert.equal(attempts.mock.callCount(), 2);
    assert.equal(disabled().length, 2);
    await f.end();
    fail = false;
    await f.start("after repair");
    assert.equal(attempts.mock.callCount(), 3);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    await f.writeScript("REVIEWED_AFTER_REPAIR\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
    assert.equal(disabled().length, 2);
    assert.equal(await readFile(f.configPath, "utf8"), diskBefore, "explicit Off is preserved without saved-setting writes");
  } finally { await f.dispose(); }
});

// #491 review: the warned review-disabled decision is scoped to its window.
// Re-arming the same turn before settlement (a queued triggering message or a
// continuation start) must not capture a late baseline that would certify the
// earlier unreviewed work, even after the capture problem is repaired.
test("explicit fallback Off: re-arming the review-disabled turn before settlement never captures; the next fresh prompt does", async () => {
  const f = await fixture({ snapshotFailureFallback: false });
  try {
    let fail = true;
    const capture = checkpoints.captureReviewCheckpoint;
    const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => fail
      ? { status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const }
      : capture(...args));
    const disabled = () => f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn"));
    await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
    await f.start();
    assert.equal(attempts.mock.callCount(), 1);
    assert.equal(disabled().length, 1);
    await f.writeScript("EARLIER_UNREVIEWED_WORK\n");
    // The agent repairs the capture problem mid-turn.
    fail = false;
    // A queued triggering custom message re-arms the same run before settlement.
    await trigger(f.rt.hooks, "message_start", { type: "message_start",
      message: { role: "custom", customType: "pi-review-background-ready", content: "background work ready" } }, f.rt.ctx);
    assert.equal(f.rt.notices.some((notice) => /could not reassert|could not be correlated/.test(notice)), false, "re-arming succeeds");
    // A continuation start in the same window is idempotent as well.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    assert.equal(attempts.mock.callCount(), 1, "no late capture for the review-disabled window");
    assert.equal(disabled().length, 1, "no repeated warning within the same turn");
    await f.writeScript("LATER_WORK_SAME_TURN\n");
    await f.end();
    assert.equal(attempts.mock.callCount(), 1, "settlement captures nothing for the disabled window");
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
    assert.equal(f.rt.sent.length, 0, "no review transmission or pass");
    assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: passed/);
    assert.equal((await f.restored())!.state.reviewWindow, undefined, "settlement closes the disabled window without a verdict");
    // The next fresh prompt opens a new window and captures normally.
    await f.start("fresh prompt after repair");
    assert.equal(attempts.mock.callCount(), 2);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    await f.writeScript("REVIEWED_FRESH_WORK\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
    assert.equal(disabled().length, 1);
  } finally { await f.dispose(); }
});

for (const boundary of ["warning", "cancelled"] as const) {
  test(`explicit fallback Off still blocks the prompt on ${boundary === "warning" ? "a failed mandatory warning" : "cancellation"}`, async () => {
    const f = await fixture({ snapshotFailureFallback: false });
    try {
      const controller = new AbortController();
      mock.method(checkpoints, "captureReviewCheckpoint", async () => {
        if (boundary === "cancelled") controller.abort(new Error("cancelled during baseline capture"));
        return { status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const };
      });
      const remembered = mock.method(checkpointFailures, "rememberReviewCheckpointFailure");
      if (boundary === "warning") {
        const notify = f.rt.ctx.ui.notify;
        mock.method(f.rt.ctx.ui, "notify", (message: string, type?: unknown) => {
          if (message.startsWith("WARNING: Review disabled")) throw new Error("injected review-disabled warning failure");
          return (notify as (message: string, type?: unknown) => number)(message, type);
        });
      }
      await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "change SCRIPT" }, f.rt.ctx);
      await assert.rejects(trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd, signal: controller.signal }, f.rt.ctx),
        boundary === "warning" ? /injected review-disabled warning failure/ : /baseline capture failed \(untracked_too_large\)/);
      assert.equal(remembered.mock.callCount(), 0, "a blocked start queues no failure");
      assert.equal(f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled")).length, 0);
      assert.doesNotMatch(f.warnings.join("\n"), /snapshot-failure fallback\)/);
      assert.equal((await f.restored())!.state.reviewWindow?.baseline, undefined);
      await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
      // A blocked attempt records no review-disabled decision: once capture is
      // repaired, the retried start of the same window captures normally.
      mock.restoreAll();
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    } finally { await f.dispose(); }
  });
}

// #803: with fallback Off, every non-cancelled initial capture failure class —
// not only acquisition — takes the same mandatory review-disabled path, with its
// bounded cause, a queued originating failure, and no re-arm before settlement.
for (const failure of ["ineligible", "unsupported", "rejection"] as const) {
  test(`explicit fallback Off: ${failure} initial capture failure warns review disabled, queues it, and retries only on the next fresh prompt`, async () => {
    const f = await fixture({ snapshotFailureFallback: false });
    try {
      let fail = true;
      const capture = checkpoints.captureReviewCheckpoint;
      const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => {
        if (!fail) return capture(...args);
        if (failure === "rejection") throw new Error("injected capture rejection\nsecond line");
        return failure === "unsupported"
          ? { status: "unsupported" as const, reason: "submodule_tracked" as const, detail: "injected unsupported" }
          : { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected storage failure" };
      });
      const queued: Array<{ window: unknown; detail: string }> = [];
      const remember = checkpointFailures.rememberReviewCheckpointFailure;
      mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
        queued.push({ window, detail });
        return remember(window, detail);
      });
      const disabled = () => f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn"));
      await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
      await f.start();
      const cause = failure === "rejection" ? /Cause: baseline capture failed \(rejected\): injected capture rejection second line\./
        : failure === "unsupported" ? /Cause: baseline capture failed \(submodule_tracked\): injected unsupported\./
          : /Cause: baseline capture failed \(raw_checkpoint_failed\): injected storage failure\./;
      assert.equal(disabled().length, 1);
      assert.match(disabled()[0]!, cause);
      assert.match(disabled()[0]!, /snapshot-failure fallback is Off/);
      assert.match(disabled()[0]!, /No snapshot coverage is available/);
      assert.match(disabled()[0]!, /will not be reviewed or reported as reviewed/);
      assert.doesNotMatch(disabled()[0]!, /\n/);
      assert.doesNotMatch(disabled()[0]!, REVIEWER_PROSE);
      assert.doesNotMatch(f.warnings.join("\n"), /Tools only \(snapshot-failure fallback\)/);
      assert.deepEqual(f.modelInputs, [], "the warning is local only");
      assert.equal(queued.length, 1);
      assert.match(queued[0]!.detail, /^baseline capture failed \(/);
      assert.equal(checkpointFailures.reviewCheckpointFailureFor(queued[0]!.window as Parameters<typeof remember>[0]), queued[0]!.detail);
      const restored = (await f.restored())!.state;
      assert.equal(restored.reviewWindow?.baseline, undefined, "no Tools only substitute baseline");
      assert.equal(restored.primarySnapshotFallback, undefined, "nothing latches");
      assert.doesNotMatch(JSON.stringify(restored), /injected/, "the queued failure is runtime-only, not persisted");
      await f.writeScript("UNREVIEWED_WORK\n");
      // Repaired mid-turn: re-arming the same window still never captures.
      fail = false;
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      assert.equal(attempts.mock.callCount(), 1, "no re-arm before settlement");
      assert.equal(disabled().length, 1);
      await f.end();
      await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
      assert.equal((await f.restored())!.state.reviewWindow, undefined);
      await f.start("fresh prompt after repair");
      assert.equal(attempts.mock.callCount(), 2, "the next fresh prompt tries a snapshot again");
      assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
      assert.equal(queued.length, 1, "a successful capture queues nothing");
    } finally { await f.dispose(); }
  });
}

/** This fixture's owned raw-checkpoint storage root in the exact host-native
 * spelling the capture creates its store with: the canonical agent directory
 * plus the product's own `sessions`/namespace/session/checkpoint chain. The
 * capture builds these paths with host `join`, so the injected storage and
 * publication faults target that same spelling instead of any separator
 * convention. */
async function ownedCheckpointStorageRoot(): Promise<string> {
  const agentDir = resolve(testAgentDir);
  const namespace = relative(agentDir, checkpoints.reviewCheckpointSessionDirectory({ agentDir, sessionId: "primary-evidence" }));
  return join(await realpath(agentDir), namespace);
}

/** Exact host-native containment: the candidate is the owned storage root
 * itself or a path below it, never a sibling path or a different root. */
function withinCheckpointStorage(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** This fixture's raw checkpoint directory in the shared test agent store. */
async function rawRecordDirectories(cwd: string): Promise<string[]> {
  const scope = { agentDir: testAgentDir, sessionId: "primary-evidence" };
  const workspace = dirname(dirname(checkpoints.rawReviewCheckpointRecordPath(scope, await realpath(cwd), { windowId: "w", owner: "o" })));
  try { return (await readdir(workspace)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

// #803: actual raw capture failures at the content, storage and record-
// publication stages all take the initial fallback (On) or the review-disabled
// path (Off). The capture's own owned-record cleanup still runs: no partial or
// unpublished record remains in the session store.
for (const enabled of [true, false]) {
  test(`actual raw content, storage and publication capture failures with fallback ${enabled ? "On" : "Off"} ${enabled ? "fall back to Tools only once" : "disable review"} and leave no owned record`, async () => {
    for (const stage of ["content", "storage", "publication"] as const) {
      const f = await fixture({ snapshotFailureFallback: enabled });
      try {
        const open = fsPromises.open;
        const mkdirOriginal = fsPromises.mkdir;
        const rename = fsPromises.rename;
        const ownedStorage = await ownedCheckpointStorageRoot();
        if (stage === "content") mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
          if (String(args[0]) === join(f.cwd, "SCRIPT")) throw Object.assign(new Error("injected acquisition EACCES"), { code: "EACCES" });
          return open(...args);
        });
        if (stage === "storage") mock.method(fsPromises, "mkdir", async (...args: Parameters<typeof mkdirOriginal>) => {
          if (withinCheckpointStorage(ownedStorage, String(args[0]))) throw Object.assign(new Error("injected storage EACCES"), { code: "EACCES" });
          return mkdirOriginal(...args);
        });
        if (stage === "publication") mock.method(fsPromises, "rename", async (...args: Parameters<typeof rename>) => {
          const destination = String(args[1]);
          if (basename(destination) === "record.json" && withinCheckpointStorage(ownedStorage, destination)) throw Object.assign(new Error("injected publication EIO"), { code: "EIO" });
          return rename(...args);
        });
        const queued: string[] = [];
        const remember = checkpointFailures.rememberReviewCheckpointFailure;
        mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
          queued.push(detail);
          return remember(window, detail);
        });
        await f.start();
        assert.deepEqual(await rawRecordDirectories(f.cwd), [], `${stage}: no owned record remains after the failed capture`);
        assert.equal(queued.length, 1, `${stage}: the originating failure is queued once`);
        assert.match(queued[0]!, /^baseline capture failed \(raw_checkpoint_failed\): /);
        if (stage === "storage") assert.match(queued[0]!, /injected storage EACCES/);
        if (stage === "publication") assert.match(queued[0]!, /injected publication EIO/);
        if (!enabled) {
          assert.equal(f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn")).length, 1);
          assert.doesNotMatch(f.warnings.join("\n"), /snapshot-failure fallback\)/);
          assert.equal((await f.restored())!.state.reviewWindow?.baseline, undefined);
          assert.equal((await f.restored())!.state.primarySnapshotFallback, undefined);
          continue;
        }
        const fallback = f.warnings.filter((warning) => warning.includes("Tools only (snapshot-failure fallback)"));
        assert.equal(fallback.length, 1, `${stage}: one prominent local fallback warning`);
        assert.ok(fallback[0]!.startsWith("WARNING: Review evidence method: Tools only (snapshot-failure fallback)."));
        assert.match(fallback[0]!, /Cause: baseline capture failed \(raw_checkpoint_failed\)/);
        assert.match(fallback[0]!, /No snapshot coverage is available/);
        assert.match(fallback[0]!, /rest of this session; snapshot capture is not retried/, "the latch transition is disclosed");
        assert.doesNotMatch(fallback[0]!, REVIEWER_PROSE);
        const latched = (await f.restored())!.state;
        assert.equal(latched.primarySnapshotFallback, undefined, "the session latch is runtime-only");
        assert.ok(latched.reviewWindow!.baseline?.kind === "tool" && latched.reviewWindow!.baseline.fallback);
        mock.restoreAll();
        // #465: the fallback applies Tools only for the session; a repaired
        // workspace is not re-captured until a new session.
        const capture = checkpoints.captureReviewCheckpoint;
        const retries = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => capture(...args));
        const laterQueued = mock.method(checkpointFailures, "rememberReviewCheckpointFailure");
        await f.writeScript("REAL_CAPTURE_FALLBACK_WORK\n");
        await f.end();
        assert.equal(await readFile(f.calls, "utf8"), "1");
        await f.start("later prompt under the session latch");
        assert.equal(retries.mock.callCount(), 0, "no snapshot retry after the session fallback");
        assert.equal(laterQueued.mock.callCount(), 0, "the later latch alone queues no fresh fallback failure");
        assert.equal(f.warnings.filter((warning) => warning.startsWith("WARNING: Review evidence method: Tools only (snapshot-failure fallback). The workspace snapshot could not be captured")).length, 1);
        assert.deepEqual(await rawRecordDirectories(f.cwd), []);
      } finally { await f.dispose(); }
    }
  });
}

for (const error of ["timeout", "aborted"] as const) {
  test(`#1216 automatic reviewer ${error} is not a hook deadline or explicit user cancellation`, async () => {
    const f = await fixture({ snapshotFailureFallback: true });
    try {
      await f.start();
      await f.writeScript("PENDING\n");
      let timeoutMs: number | undefined;
      mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
        timeoutMs = request.timeoutMs;
        return { reviewerId: request.id, verdict: "error", summary: `reviewer ${error}`, findings: [], error };
      });
      await f.end();
      assert.equal(timeoutMs, 15000, "the configured reviewer budget reached the adapter");
      const notices = f.rt.notices.join("\n");
      assert.doesNotMatch(notices, /review cancelled|hit its time limit|snapshot-failure fallback|review gate: passed/);
      const state = (await f.restored())!.state;
      assert.equal(state.reviewInProgress, false);
      if (error === "timeout") {
        assert.match(notices, /reviewer failed .*reviewer timed out/);
        assert.equal(state.reviewWindow!.reviewHistory.at(-1)?.verdict, "error");
        assert.match(f.rt.sent.at(-1)!.message, /reviewer timeout/);
      } else {
        assert.match(notices, /automatic review was interrupted/);
        assert.equal(state.reviewWindow!.reviewHistory.length, 0);
        assert.equal(f.rt.sent.length, 0);
      }
    } finally { await f.dispose(); }
  });
}

test("fallback cannot rescue a reviewer error; a damaged existing baseline is never trusted as fallback basis", async () => {
  const f = await fixture({ snapshotFailureFallback: true });
  try {
    await f.start();
    await f.writeScript("PENDING\n");
    const reviewer = mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => ({ reviewerId: request.id, verdict: "error", summary: "injected reviewer failure", findings: [], error: "invalid_output" }));
    await f.commands.get("review-now")!("", f.rt.ctx);
    assert.match(f.rt.sent[0]!.message, /injected reviewer failure/);
    assert.doesNotMatch(f.rt.sent[0]!.message, /Tools only \(snapshot-failure fallback\)/);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    reviewer.mock.restore();
    // #803: a typed damaged-baseline verification failure settles through the
    // disclosed fallback with a fresh tool basis, never the damaged record.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("PENDING_AFTER_DAMAGE\n");
    const loaded = mock.method(checkpoints, "loadReviewCheckpoint", async () => ({ status: "failed" as const, reason: "checkpoint_digest_mismatch" as const }));
    await f.end();
    loaded.mock.restore();
    const warning = f.warnings.find((message) => message.includes("Tools only (snapshot-failure fallback)"));
    assert.ok(warning);
    assert.match(warning, /Cause: (re-)?verifying baseline failed \(checkpoint_digest_mismatch\)/);
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent.at(-1)!.message, /Tools only \(snapshot-failure fallback\)/);
    const baseline = (await f.restored())!.state.reviewWindow!.baseline;
    assert.ok(baseline?.kind === "tool" && baseline.fallback, "never the damaged checkpoint");
  } finally { await f.dispose(); }
});

// #803: fallback Off typed settlement outcomes over the real hooks and manual
// commands: a local review-disabled warning, never a pass, no-change close or
// reviewer error, and the window, obligation and history are kept.
test("fallback Off unavailable evidence settles automatic, /review-now and /ask-reviewer without a fabricated outcome", async () => {
  const f = await fixture({ snapshotFailureFallback: false });
  try {
    await f.start();
    await f.writeScript("UNREVIEWED_OFF_WORK\n");
    const afterCapture = mock.method(checkpoints, "captureReviewAfterCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    const disabled = () => f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled: review snapshot evidence was unavailable (settlement_capture: patch_too_large)"));
    const fabricated = /review gate: (passed|reviewer failed|no changes detected|changes requested)|ask-reviewer failed/;
    await f.end();
    assert.equal(disabled().length, 1, "the automatic settlement warns through the local warning sink");
    await f.commands.get("review-now")!("", f.rt.ctx);
    assert.equal(disabled().length, 2);
    assert.match(f.rt.notices.at(-1)!, /^review gate: \/review-now ran no reviewer because review snapshot evidence was unavailable/);
    await f.commands.get("ask-reviewer")!("is this safe?", f.rt.ctx);
    assert.equal(disabled().length, 3);
    assert.match(f.rt.notices.at(-1)!, /^review gate: \/ask-reviewer ran no reviewer because review snapshot evidence was unavailable/);
    assert.equal(afterCapture.mock.callCount(), 3);
    assert.doesNotMatch(f.rt.notices.join("\n"), fabricated);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
    assert.equal(f.rt.sent.length, 0);
    assert.deepEqual(f.modelInputs, []);
    const window = (await f.restored())!.state.reviewWindow!;
    assert.equal(window.baseline?.kind, "checkpoint", "the obligation keeps its own basis");
    assert.equal(window.reviewHistory.length, 0, "no result is invented");
    assert.ok(window.evidence.events.length > 0, "retained tool evidence is kept");
    // Once evidence is available again, the same window reviews normally.
    afterCapture.mock.restore();
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("REVIEWED_AFTER_REPAIR\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(await readFile(f.prompt, "utf8"), /UNREVIEWED_OFF_WORK|REVIEWED_AFTER_REPAIR/);
  } finally { await f.dispose(); }
});

test("a queued fallback Off settings capture failure skips exactly one automatic settlement without a rebase", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false });
  try {
    await f.start();
    await f.writeScript("TOOLS_ONLY_WORK\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const queued: Array<Parameters<typeof checkpointFailures.rememberReviewCheckpointFailure>[0]> = [];
    const remember = checkpointFailures.rememberReviewCheckpointFailure;
    mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
      queued.push(window);
      return remember(window, detail);
    });
    const capture = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "capture_inconsistent" as const, detail: "injected race" }));
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(queued.length, 1);
    const before = (await f.restored())!.state.reviewWindow!;
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("UNREVIEWED_AFTER_TRANSITION\n");
    await f.end();
    assert.equal(capture.mock.callCount(), 1, "the skipped settlement captures no new baseline");
    assert.equal(await readFile(f.calls, "utf8"), "1", "no reviewer runs for the skipped settlement");
    assert.match(f.warnings.at(-1)!, /^WARNING: Review disabled: review snapshot evidence was unavailable \(checkpoint_capture: capture_inconsistent\) and the snapshot-failure fallback is Off\. Cause: Primary Tools only → Tools \+ workspace changes snapshot baseline capture failed \(capture_inconsistent\): injected race\./);
    assert.doesNotMatch(f.rt.notices.slice(-3).join("\n"), /review gate: (passed|reviewer failed|no changes detected)/);
    assert.equal(checkpointFailures.reviewCheckpointFailureFor(queued[0]), undefined, "the queued failure is consumed");
    const after = (await f.restored())!.state.reviewWindow!;
    assert.deepEqual(after.baseline, before.baseline, "no substitute or rebase");
    assert.deepEqual(after.reviewHistory, before.reviewHistory);
    // The next settlement is ordinary again: the tool basis retries capture.
    capture.mock.restore();
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("REVIEWED_AGAIN\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "2");
  } finally { await f.dispose(); }
});

/** Queue a fallback Off Tools only → Tools + workspace changes capture failure
 * on a reviewed window; returns the live window the record is keyed by. */
async function queueOffTransitionFailure(f: Awaited<ReturnType<typeof fixture>>) {
  await f.start();
  await f.writeScript("TOOLS_ONLY_WORK\n");
  await f.end();
  assert.equal(await readFile(f.calls, "utf8"), "1");
  const queued: Array<Parameters<typeof checkpointFailures.rememberReviewCheckpointFailure>[0]> = [];
  const remember = checkpointFailures.rememberReviewCheckpointFailure;
  mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
    queued.push(window);
    return remember(window, detail);
  });
  const capture = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "capture_inconsistent" as const, detail: "injected race" }));
  await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
  assert.equal(queued.length, 1);
  assert.ok(checkpointFailures.reviewCheckpointFailureFor(queued[0]));
  return { window: queued[0]!, capture };
}

test("a queued fallback Off settings failure: /ask-reviewer honors it unconsumed; /review-now settles it without a replacement or reviewer", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false });
  try {
    const { window, capture } = await queueOffTransitionFailure(f);
    const before = (await f.restored())!.state.reviewWindow!;
    const disabled = () => f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled: review snapshot evidence was unavailable (checkpoint_capture: capture_inconsistent)"));
    await f.commands.get("ask-reviewer")!("is this safe?", f.rt.ctx);
    assert.match(f.rt.notices.at(-1)!, /^review gate: \/ask-reviewer ran no reviewer/);
    assert.equal(disabled().length, 1);
    assert.ok(checkpointFailures.reviewCheckpointFailureFor(window), "a question never consumes the queued failure");
    await f.commands.get("review-now")!("", f.rt.ctx);
    assert.match(f.rt.notices.at(-1)!, /^review gate: \/review-now ran no reviewer/);
    assert.equal(disabled().length, 2);
    assert.equal(checkpointFailures.reviewCheckpointFailureFor(window), undefined, "the manual settlement consumes it");
    assert.equal(capture.mock.callCount(), 1, "no replacement capture by the question or manual review");
    assert.equal(await readFile(f.calls, "utf8"), "1", "no reviewer runs");
    assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: (reviewer failed|no changes detected)|ask-reviewer failed/);
    const after = (await f.restored())!.state.reviewWindow!;
    assert.deepEqual(after.baseline, before.baseline, "no substitute or rebase");
    assert.deepEqual(after.reviewHistory, before.reviewHistory);
  } finally { await f.dispose(); }
});

test("a rejecting review-disabled warning keeps the queued failure and does not strand held user input", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false });
  try {
    const { window } = await queueOffTransitionFailure(f);
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("UNREVIEWED_AFTER_TRANSITION\n");
    const notify = f.rt.ctx.ui.notify as (message: string, type?: unknown) => unknown;
    let rejected = 0;
    f.rt.ctx.ui.notify = (async (message: string, type?: unknown) => {
      if (message.startsWith("WARNING: Review disabled: review snapshot evidence was unavailable (checkpoint_capture")) {
        rejected += 1;
        // Input arrives while the owned review holds settlement input.
        await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "HELD_DURING_WARNING" }, f.rt.ctx);
        throw new Error("injected warning transport failure");
      }
      return notify(message, type);
    }) as unknown as typeof f.rt.ctx.ui.notify;
    await f.end();
    assert.match(f.rt.notices.join("\n"), /automatic review failed.*injected warning transport failure.*not reviewed/);
    f.rt.ctx.ui.notify = notify as typeof f.rt.ctx.ui.notify;
    assert.equal(rejected, 1);
    assert.ok(checkpointFailures.reviewCheckpointFailureFor(window), "the failure stays queued");
    assert.ok(f.rt.sent.some((entry) => entry.message === "HELD_DURING_WARNING"), "held input is released");
    const state = (await f.restored())!.state;
    assert.deepEqual(state.queuedUserInputsDuringReview, []);
    assert.equal(state.reviewInProgress, false);
    assert.equal(await readFile(f.calls, "utf8"), "1", "no reviewer runs");
    // The next settlement handles and consumes it through the same path.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.end();
    assert.match(f.warnings.at(-1)!, /^WARNING: Review disabled: review snapshot evidence was unavailable \(checkpoint_capture: capture_inconsistent\)/);
    assert.equal(checkpointFailures.reviewCheckpointFailureFor(window), undefined);
    assert.equal(await readFile(f.calls, "utf8"), "1");
  } finally { await f.dispose(); }
});

test("/ask-reviewer cancelled during status cleanup after unavailable evidence completes as a cancellation", async () => {
  const f = await fixture({ snapshotFailureFallback: false });
  try {
    await f.start();
    await f.writeScript("QUESTION_WORK\n");
    mock.method(checkpoints, "captureReviewAfterCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    await f.end();
    const controller = new AbortController();
    const ui = { ...f.rt.ctx.ui, setStatus: (key: string, text: string | undefined) => {
      // The shared question has already returned when its status clears.
      if (key === "review-gate" && text === undefined) controller.abort("escape");
    } };
    const noticeCount = f.rt.notices.length;
    await f.commands.get("ask-reviewer")!("is this safe?", { ...f.rt.ctx, ui, signal: controller.signal });
    assert.ok(controller.signal.aborted);
    const added = f.rt.notices.slice(noticeCount).join("\n");
    assert.match(added, /cancel/i);
    assert.doesNotMatch(added, /ran no reviewer|reviewer failed|ask-reviewer failed/);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
  } finally { await f.dispose(); }
});

async function settleUntil(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(condition(), what);
}

test("a busy /ask-reviewer over an initial fallback Off arm failure warns, runs no reviewer, and leaves the failure queued", async () => {
  const f = await fixture({ snapshotFailureFallback: false });
  try {
    const queued: Array<Parameters<typeof checkpointFailures.rememberReviewCheckpointFailure>[0]> = [];
    const remember = checkpointFailures.rememberReviewCheckpointFailure;
    mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
      queued.push(window);
      return remember(window, detail);
    });
    const capture = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected storage failure" }));
    await f.start();
    assert.equal(queued.length, 1);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline, undefined);
    await f.writeScript("UNREVIEWED_BUSY_QUESTION\n");
    const steering = () => f.rt.sent.filter((entry) => entry.message.startsWith("Reviewer consultation requested"));
    const question = f.commands.get("ask-reviewer")!("is this safe?", f.rt.ctx);
    await settleUntil(() => steering().length === 1, "the active turn is asked to pause");
    await f.end(); // settles the paused turn, then the question proceeds
    await question;
    assert.ok(f.warnings.some((warning) => warning.startsWith("WARNING: Review disabled: review snapshot evidence was unavailable (checkpoint_capture: raw_checkpoint_failed)")));
    assert.match(f.rt.notices.at(-1)!, /^review gate: \/ask-reviewer ran no reviewer/);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
    assert.deepEqual(f.rt.sent.filter((entry) => !steering().includes(entry)), [], "no answer is steered into the turn");
    assert.equal(capture.mock.callCount(), 1, "no replacement capture");
    assert.ok(checkpointFailures.reviewCheckpointFailureFor(queued[0]), "a question never consumes the queued failure");
    // The live window: a baseline-less window holding tool evidence is not a
    // restorable persisted shape (pre-existing persistence invariant).
    assert.equal(queued[0]!.baseline, undefined, "no basis is installed");
    assert.equal(queued[0]!.activeExchange?.baseline, undefined);
    assert.equal((await f.restored())?.state.reviewWindow, undefined, "only the waiting question keeps the retired window");
    assert.equal((await f.restored())?.state.lastQuestionWindow, undefined, "never kept as a question window");
    // The next fresh prompt opens a new window, retries capture and reviews.
    capture.mock.restore();
    await f.start("fresh prompt after the disabled turn");
    const fresh = (await f.restored())!.state.reviewWindow!;
    assert.notEqual(fresh.id, queued[0]!.id);
    assert.equal(fresh.baseline?.kind, "checkpoint", "the next prompt retries capture");
    await f.writeScript("FRESH_REVIEWED_EDIT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
  } finally { await f.dispose(); }
});

test("a late cancellation of a no-invocation queued On outcome wins over no-change handling in /review-now and the automatic hook", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: true });
  try {
    await f.start();
    await f.writeScript("TOOLS_ONLY_WORK\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const queued: Array<Parameters<typeof checkpointFailures.rememberReviewCheckpointFailure>[0]> = [];
    const remember = checkpointFailures.rememberReviewCheckpointFailure;
    mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
      queued.push(window);
      return remember(window, detail);
    });
    mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(queued.length, 1);
    const window = queued[0]!;
    const noChange = /review gate: no changes detected|Unattributed changes/;
    // /review-now: the queued On outcome invokes no reviewer; cancel during status cleanup.
    const manual = new AbortController();
    const manualUi = { ...f.rt.ctx.ui, setStatus: (key: string, text: string | undefined) => {
      if (key === "review-gate" && text === undefined) manual.abort("escape");
    } };
    let mark = f.rt.notices.length;
    await f.commands.get("review-now")!("", { ...f.rt.ctx, ui: manualUi, signal: manual.signal });
    assert.ok(manual.signal.aborted);
    assert.doesNotMatch(f.rt.notices.slice(mark).join("\n"), noChange);
    assert.match(f.rt.notices.slice(mark).join("\n"), /cancel/i);
    assert.ok((await f.restored())!.state.reviewWindow, "the window is not closed");
    assert.ok(checkpointFailures.reviewCheckpointFailureFor(window), "a cancelled outcome keeps the failure queued");
    assert.equal(await readFile(f.calls, "utf8"), "1");
    // Automatic: an empty response turn. Input arrives while the owned review
    // holds it; /review-cancel lands during status cleanup, after the outcome.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    const setStatus = (f.rt.ctx.ui as { setStatus?: unknown }).setStatus;
    let heldInput: Promise<void> | undefined;
    let cancelRequest: Promise<void> | undefined;
    (f.rt.ctx.ui as { setStatus?: unknown }).setStatus = (key: string, text: string | undefined) => {
      if (key !== "review-gate") return;
      if (text !== undefined) heldInput ??= trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "HELD_THEN_CANCELLED" }, f.rt.ctx);
      else cancelRequest ??= f.commands.get("review-cancel")!("", f.rt.ctx);
    };
    mark = f.rt.notices.length;
    try {
      await f.end();
      await heldInput;
      await cancelRequest;
    } finally {
      (f.rt.ctx.ui as { setStatus?: unknown }).setStatus = setStatus;
    }
    assert.ok(heldInput && cancelRequest, "status updated and cleared");
    assert.doesNotMatch(f.rt.notices.slice(mark).join("\n"), /no active review to cancel/, "the cancellation reached the owned review");
    assert.doesNotMatch(f.rt.notices.slice(mark).join("\n"), noChange);
    assert.ok(!f.rt.sent.some((entry) => entry.message === "HELD_THEN_CANCELLED"), "cancelled held input is not resent");
    assert.ok((await f.restored())!.state.reviewWindow, "the window is not closed");
    assert.ok(checkpointFailures.reviewCheckpointFailureFor(window), "the failure stays queued");
    assert.equal(await readFile(f.calls, "utf8"), "1");
  } finally { await f.dispose(); }
});

test("an explicit Tools only reset retires a stale queued capture failure; a later successful snapshot switch reviews the next edit", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false });
  try {
    const { window, capture } = await queueOffTransitionFailure(f);
    capture.mock.restore();
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(checkpointFailures.reviewCheckpointFailureFor(window), undefined, "the reset retires the old diagnostic");
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint", "a valid snapshot baseline is installed");
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("SNAPSHOT_REVIEWED_EDIT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "2");
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
    assert.doesNotMatch(f.warnings.slice(-2).join("\n"), /Review disabled: review snapshot evidence was unavailable/);
  } finally { await f.dispose(); }
});

test("Primary policy apply during an active reviewer defers reset until settlement and next run", async () => {
  const f = await fixture();
  let finish: (() => void) | undefined;
  try {
    await f.start();
    await f.writeScript("RUNNING_REVIEW_EVIDENCE\n");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      entered(); await gate;
      return { reviewerId: request.id, verdict: "pass", summary: "original snapshot review", findings: [] };
    });
    const ending = f.end();
    await started;
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Save changes"]);
    assert.match(f.warnings.join("\n"), /pending until the running review settles/);
    assert.doesNotMatch(f.warnings.join("\n"), /CURRENT Primary collected evidence.*RESET/);
    assert.deepEqual(f.modelInputs, [], "a deferred evidence change is not model input");
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    finish!();
    await ending;
    assert.match(f.rt.sent[0]!.message, /Review evidence method: Tools \+ workspace changes/);
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    assert.match(f.warnings.join("\n"), /CURRENT Primary collected evidence.*RESET/);
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 0);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "tool");
  } finally { finish?.(); await f.dispose(); }
});

test("tool-only correction inverse is reviewed and manual reviewer questions need no workspace capture", async () => {
  const f = await fixture({ primaryToolOnly: true });
  try {
    let reviews = 0;
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews++;
      return { reviewerId: request.id, verdict: reviews === 1 ? "needs_changes" : "pass", summary: reviews === 1 ? "restore the original SCRIPT" : "validated inverse", findings: [] };
    });
    await f.start();
    await f.writeScript("BAD_SCRIPT\n");
    await f.end();
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("BEFORE_SCRIPT\n");
    await f.end();
    assert.equal(reviews, 2);
    const bundle = extractBundleDir(f.rt.sent[1]!.message, 2);
    const inverse = await readFile(join(bundle, "exchanges/0002/side-effects.patch"), "utf8");
    assert.match(inverse, /-BAD_SCRIPT/);
    assert.match(inverse, /\+BEFORE_SCRIPT/);
    mock.method(checkpoints, "captureReviewCheckpoint", async () => { throw new Error("tool-only question must not capture workspace"); });
    await f.commands.get("ask-reviewer")!("Does the inverse meet the request?", f.rt.ctx);
    assert.equal(reviews, 3);
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools only/);
  } finally { await f.dispose(); }
});

test("Primary Tools only: summary-only and read-only turns run no automatic reviewer; mutation-capable work still reviews", async () => {
  const f = await fixture({ primaryToolOnly: true });
  try {
    // #465: an evidence method, assistant summary, or known read-only
    // observation is not reviewable work.
    await f.start("assess the supplied context");
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
    await f.start("inspect SCRIPT");
    await trigger(f.rt.hooks, "tool_call", { toolName: "read", input: { path: "SCRIPT" } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "read", input: { path: "SCRIPT" }, result: { content: [{ type: "text", text: "BEFORE_SCRIPT" }] } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "grep", input: { pattern: "X" }, isError: true, result: { content: [{ type: "text", text: "no match" }] } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_call", { toolName: "GitRead", input: { args: ["status"] } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "GitRead", input: { args: ["status"] }, result: { content: [{ type: "text", text: "clean" }] } }, f.rt.ctx);
    // An unobserved outside write is outside this evidence method.
    await writeFile(join(f.cwd, "REPORT"), "outside-only report\n");
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
    assert.equal(f.rt.sent.length, 0, "no review transmission, follow-up, or steering");
    assert.deepEqual(f.modelInputs, []);
    assert.doesNotMatch(f.rt.notices.join("\n"), /Review evidence method/, "no method notice labels a review that never ran");
    // Unknown commands do not qualify. A redirect does.
    await f.start("run the generator");
    await trigger(f.rt.hooks, "tool_call", { toolName: "bash", input: { command: "make generate" } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "bash", input: { command: "make generate" }, result: { content: [{ type: "text", text: "ok" }] } }, f.rt.ctx);
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
    await f.start("write the report");
    await trigger(f.rt.hooks, "tool_call", { toolName: "bash", input: { command: "make generate > REPORT" } }, f.rt.ctx);
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    assert.match(f.rt.sent[0]!.message, /Review evidence method: Tools only\./);
    assert.ok(f.warnings.some((warning) => warning.startsWith("WARNING: Review evidence method: Tools only.")), "an actual review is labeled locally");
  } finally { await f.dispose(); }
});

test("an eligible fallback applies Tools only for the session: one local warning, no capture retry, edits review, no-change does not, Save keeps config", async () => {
  const f = await fixture({ snapshotFailureFallback: true });
  try {
    await f.start();
    await f.writeScript("FALLBACK_ONE\n");
    // #803: settlement capture is the frozen after-checkpoint; any later arm
    // capture attempt is counted as a retry too.
    const failed = async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const });
    const afterCapture = mock.method(checkpoints, "captureReviewAfterCheckpoint", failed);
    const armCapture = mock.method(checkpoints, "captureReviewCheckpoint", failed);
    const capture = { mock: { callCount: () => afterCapture.mock.callCount() + armCapture.mock.callCount(), restore: () => { afterCapture.mock.restore(); armCapture.mock.restore(); } } };
    await f.end();
    assert.equal(capture.mock.callCount(), 1);
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const fallbackWarnings = () => f.warnings.filter((warning) => warning.includes("snapshot-failure fallback"));
    assert.equal(fallbackWarnings().length, 1);
    assert.match(fallbackWarnings()[0]!, /Primary uses Tools only for the rest of this session; snapshot capture is not retried automatically/);
    assert.doesNotMatch(fallbackWarnings()[0]!, REVIEWER_PROSE);
    // Later turns and reviews act as Tools only without any capture attempt.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("FALLBACK_TWO\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "2");
    assert.match(f.rt.sent[1]!.message, /Tools only \(snapshot-failure fallback\)/);
    const bundle = extractBundleDir(f.rt.sent[1]!.message, 2);
    assert.match(await readFile(join(bundle, "reviews/0002/side-effect.patch.diff"), "utf8"), /FALLBACK_TWO/);
    assert.equal(JSON.parse(await readFile(join(bundle, "reviews/0002/metadata.json"), "utf8")).evidenceMethod, "tool-only-fallback");
    const sentAfterEdits = f.rt.sent.length;
    for (const text of ["just answer", "another question"]) {
      await f.start(text);
      await writeFile(join(f.cwd, "REPORT"), `${text}\n`);
      await f.end();
    }
    await f.commands.get("review-now")!("", f.rt.ctx);
    assert.match(f.rt.notices.at(-1)!, /no (changes detected|active review window)/);
    assert.equal(await readFile(f.calls, "utf8"), "2", "no-change turns run no reviewer");
    assert.equal(f.rt.sent.length, sentAfterEdits);
    assert.equal(capture.mock.callCount(), 1, "zero snapshot retries after the first eligible fallback");
    assert.equal(fallbackWarnings().length, 1, "the fallback warning is shown only at its transition");
    assert.deepEqual(f.modelInputs, []);
    // An unrelated Save never persists the session-only fallback.
    const diskBefore = JSON.parse(await readFile(f.configPath, "utf8"));
    await f.settings(["Save changes"]);
    const saved = JSON.parse(await readFile(f.configPath, "utf8"));
    assert.notEqual(diskBefore.review.evidence.primaryToolOnly, true);
    assert.equal(saved.review.evidence.primaryToolOnly, false, "Save writes the configured preference, never the session fallback");
    assert.equal(saved.review.evidence.snapshotFailureFallback, true);
    assert.doesNotMatch(f.warnings.join("\n"), /RESET/);
    await f.start("still Tools only after Save");
    await f.end();
    assert.equal(capture.mock.callCount(), 1);
    // A new session resumes the configured snapshot preference.
    capture.mock.restore();
    await trigger(f.rt.hooks, "session_start", { type: "session_start", reason: "new" }, f.rt.ctx);
    await f.start("new session work");
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    await f.writeScript("NEW_SESSION_SNAPSHOT\n");
    await f.end();
    assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
  } finally { await f.dispose(); }
});

test("explicit evidence reset preserves outstanding correction requirements, budget and delivery history", async () => {
  const f = await fixture();
  try {
    let reviews = 0;
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews++;
      return { reviewerId: request.id, verdict: reviews === 1 ? "needs_changes" : "pass", summary: reviews === 1 ? "ORIGINAL_CORRECTION_REQUIRED" : "validated correction", findings: [] };
    });
    await f.start();
    await f.writeScript("REQUIRES_CORRECTION\n");
    await f.end();
    const before = (await f.restored())!.state;
    assert.equal(before.reviewWindow!.reviewHistory.at(-1)!.verdict, "needs_changes");
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    const after = (await f.restored())!.state;
    assert.deepEqual(after.reviewWindow!.reviewHistory, before.reviewWindow!.reviewHistory);
    assert.equal(after.reviewWindow!.correctionCycles, before.reviewWindow!.correctionCycles);
    assert.equal(after.reviewWindow!.activeExchange!.reviewResponseMode, "correction");
    assert.deepEqual(after.pendingModelDeliveries, before.pendingModelDeliveries);
    assert.equal(after.reviewWindow!.evidence.events.length, 0);
    assert.match(f.warnings.join("\n"), /correction requirements and pending deliveries remain in force/);
    // #461: an event-free response is not reviewed, and the reset cannot turn
    // it into an accepted response: the correction stays unresolved.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.end();
    assert.equal(reviews, 1);
    assert.equal((await f.restored())!.state.reviewWindow!.reviewHistory.at(-1)!.verdict, "needs_changes");
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("CORRECTED\n");
    await f.end();
    assert.equal(reviews, 2);
    const bundle = extractBundleDir(f.rt.sent[1]!.message, 2);
    assert.match(await readFile(join(bundle, "reviews/0002/request.md"), "utf8"), /ORIGINAL_CORRECTION_REQUIRED/);
  } finally { await f.dispose(); }
});

test("production Ctrl+S in the evidence submenu persists and resets Primary exactly once", async () => {
  const f = await fixture({}, false);
  try {
    await f.start();
    await f.writeScript("PRE_CTRL_S_EVIDENCE\n");
    await f.end();
    const menu = createTuiSettingsContext([
      [...Array.from({ length: 6 }, () => KEY_DOWN), KEY_ENTER],
      // Review submenu → Evidence methods: the three per-provider rows come
      // first, so Evidence methods sits two rows lower than before (#736).
      [...Array.from({ length: 7 }, () => KEY_DOWN), KEY_ENTER],
      [KEY_ENTER],
      ["\x13"],
    ]);
    setMenuTuiHost({ ...menu.host, matchesCtrlS: (data) => matchesKey(data, Key.ctrl("s")) });
    const base = menu.context as { ui: Record<string, unknown> };
    try {
      await f.commands.get("review-settings")!("", { ...f.rt.ctx, ...base,
        ui: { ...base.ui, notify: (message: string, type?: unknown) => (f.rt.ctx.ui.notify as (message: string, type?: unknown) => unknown)(message, type) },
      });
    } finally { setMenuTuiHost(undefined); }
    assert.equal(menu.exhausted(), false);
    assert.equal(JSON.parse(await readFile(f.configPath, "utf8")).review.evidence.primaryToolOnly, true);
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 0);
    assert.equal(f.warnings.filter((warning) => warning.includes("collected evidence was RESET")).length, 1);
    // #465: the native TUI menu Save path delivers only the local warning.
    assert.deepEqual(f.modelInputs, []);
    assert.equal(f.rt.sent.length, 0);
    assert.doesNotMatch(f.warnings.join("\n"), REVIEWER_PROSE);
  } finally { await f.dispose(); }
});

test("explicit worker policies are independent of Primary, and tool-only identity never claims exact candidate review", async () => {
  const f = await fixture({ primaryToolOnly: true });
  let directBundle: string | undefined;
  try {
    const config = normalizeConfig(JSON.parse(await readFile(f.configPath, "utf8")));
    const before = await createWorkspaceSnapshot(f.cwd, config);
    await writeFile(join(f.cwd, "REPORT"), "WORKER_SNAPSHOT_POLICY\n");
    const snapshot = await runReview({ cwd: f.cwd, request: "explicit worker snapshot", before, config,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "worktree" },
    });
    directBundle = snapshot.bundleDir;
    assert.equal(snapshot.evidenceMethod, "snapshot");
    assert.match(await readFile(join(directBundle!, "reviews/0001/patch.diff"), "utf8"), /WORKER_SNAPSHOT_POLICY/);
    await removeReviewBundle(directBundle!); directBundle = undefined;
    await f.start();
    await f.writeScript("WORKER_TOOL_CONTENT\n");
    await f.end();
    const evidence = (await f.restored())!.state.reviewWindow!.evidence;
    const identity = { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40) };
    const tool = await runReview({ cwd: f.cwd, request: "explicit worker tool evidence", before, config, evidence,
      evidencePolicy: { toolOnly: true, snapshotFailureFallback: false, scope: "worktree" },
      changeIdentity: identity,
      exactChange: { changedPaths: ["REPORT"], patch: "EXACT_PATCH_MUST_NOT_BECOME_TOOL_EVIDENCE", truncated: false, omitted: [] },
    });
    directBundle = tool.bundleDir;
    assert.equal(tool.evidenceMethod, "tool-only");
    const prompt = await readFile(join(directBundle!, "reviews/0001/reviewer-context.md"), "utf8");
    assert.match(prompt, /checkpoint\/landing association only/);
    assert.match(prompt, /does NOT certify this exact candidate snapshot/);
    assert.doesNotMatch(prompt, /EXACT_PATCH_MUST_NOT_BECOME_TOOL_EVIDENCE/);
    assert.match(prompt, /WORKER_TOOL_CONTENT/);
    assert.deepEqual(JSON.parse(await readFile(join(directBundle!, "reviews/0001/metadata.json"), "utf8")).changeIdentity, identity);
    await removeReviewBundle(directBundle!); directBundle = undefined;
    const fallback = await runReview({ cwd: f.cwd, request: "worker's preceding acquisition failed", before, config, evidence,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
      evidenceCaptureFailure: new ReviewEvidenceCaptureFailure("owned review-evidence acquisition unavailable"),
      changeIdentity: identity,
    });
    directBundle = fallback.bundleDir;
    assert.equal(fallback.evidenceMethod, "tool-only-fallback");
    const metadata = JSON.parse(await readFile(join(directBundle!, "reviews/0001/metadata.json"), "utf8"));
    assert.equal(metadata.evidenceMethod, "tool-only-fallback");
    assert.equal(metadata.evidenceScope, "worktree");
    assert.equal(metadata.exactSnapshotReviewed, false);
  } finally {
    if (directBundle) await removeReviewBundle(directBundle);
    await f.dispose();
  }
});

test("worker acquisition handoff cannot bypass fallback Off, cancellation, or a typed baseline's integrity", async () => {
  const f = await fixture({ snapshotFailureFallback: true });
  try {
    await f.start();
    const config = normalizeConfig(JSON.parse(await readFile(f.configPath, "utf8")));
    const before = (await f.restored())!.state.reviewWindow!.baseline!;
    const input = { cwd: f.cwd, request: "external acquisition handoff", before, config,
      evidenceCaptureFailure: new ReviewEvidenceCaptureFailure("actual preceding evidence acquisition failure"),
      checkpointScope: { agentDir: testAgentDir, sessionId: "primary-evidence" },
    };
    // #803: fallback Off settles typed and unreviewed instead of throwing.
    const off = await runReview({ ...input, evidencePolicy: { toolOnly: false, snapshotFailureFallback: false, scope: "worktree" } });
    assert.equal(off.noReviewReason, "snapshot_evidence_unavailable");
    assert.equal(off.result, undefined);
    assert.deepEqual(off.evidenceFailure, { operation: "evidence_acquisition", reason: "acquisition_failed" });
    const controller = new AbortController(); controller.abort(new Error("cancelled before handoff"));
    const cancelled = await runReview({ ...input, signal: controller.signal, evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" } });
    assert.equal(cancelled.changed, true);
    assert.equal(cancelled.result?.error, "aborted");
    assert.equal(cancelled.result?.processSettlement, "confirmed");
    assert.equal(cancelled.reviewedBaseline, undefined, "a cancelled handoff never promotes an unverified baseline");
    assert.equal(cancelled.reviewerResults, undefined);
    const window = (await f.restored())!.state.reviewWindow!;
    const wrongKind = await createWorkspaceSnapshot(f.cwd, config);
    await assert.rejects(runReview({ ...input, before: wrongKind, window, evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" } }), /mixed evidence baseline kinds/);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
    mock.method(checkpoints, "loadReviewCheckpoint", async () => ({ status: "failed" as const, reason: "checkpoint_digest_mismatch" as const }));
    // #803: the damaged typed baseline is never trusted as the fallback basis.
    const damaged = await runReview({ ...input, evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" } });
    assert.deepEqual(damaged.evidenceFailure, { operation: "baseline_verification", reason: "checkpoint_digest_mismatch" });
    assert.equal(damaged.evidenceMethod, "tool-only-fallback");
    assert.equal(damaged.reviewedBaseline?.kind, "tool");
  } finally { await f.dispose(); }
});

// #803: with fallback Off, a Tools only → Tools + workspace changes capture
// failure of any class no longer blocks work. The mandatory local warning names
// the cause; prior observations/history are retained without a Tools only
// substitute or rebase, and the queued failure is left for settlement.
for (const failure of ["acquisition", "ineligible", "rejection"] as const) {
  test(`Primary Tools only → Tools + workspace changes ${failure} capture failure with fallback Off warns, retains evidence, and queues the failure`, async () => {
    const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false }, false);
    try {
      await f.start();
      await f.writeScript("RETAIN_WHEN_SNAPSHOT_FAILS\n");
      await f.end();
      const before = (await f.restored())!.state.reviewWindow!;
      const diskBefore = await readFile(f.configPath, "utf8");
      const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async () => {
        if (failure === "rejection") throw new Error("injected policy capture rejection");
        return failure === "acquisition"
          ? { status: "failed" as const, reason: "patch_too_large" as const, detail: "injected acquisition", evidenceCaptureFailure: true as const }
          : { status: "failed" as const, reason: "capture_inconsistent" as const, detail: "injected race" };
      });
      const queued: Array<{ window: unknown; detail: string }> = [];
      const remember = checkpointFailures.rememberReviewCheckpointFailure;
      mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
        queued.push({ window, detail });
        return remember(window, detail);
      });
      await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
      assert.equal(attempts.mock.callCount(), 1);
      const warning = f.warnings.at(-1)!;
      assert.ok(warning.startsWith("WARNING: Review disabled for this turn"));
      assert.match(warning, /snapshot-failure fallback is Off/);
      assert.match(warning, /No snapshot coverage is available/);
      assert.match(warning, /will not be reviewed or reported as reviewed/);
      assert.match(warning, /Primary evidence preference changed: Tools only → Tools \+ workspace changes; existing Tools only observations and history are retained, not substituted or rebased\./);
      assert.match(warning, failure === "rejection" ? /Cause: Primary Tools only → Tools \+ workspace changes snapshot baseline capture failed \(rejected\): injected policy capture rejection\./
        : failure === "acquisition" ? /\(patch_too_large\): injected acquisition\./ : /\(capture_inconsistent\): injected race\./);
      assert.doesNotMatch(warning, /snapshot-failure fallback\)|RESET/);
      assert.doesNotMatch(warning, REVIEWER_PROSE);
      const after = (await f.restored())!.state;
      assert.deepEqual(after.reviewWindow!.baseline, before.baseline, "no substitute or rebase");
      assert.deepEqual(after.reviewWindow!.evidence, before.evidence, "prior observations retained");
      assert.equal(after.primarySnapshotFallback, undefined, "nothing latches with fallback Off");
      assert.doesNotMatch(JSON.stringify(after), /injected/, "the queued failure is runtime-only, not persisted");
      assert.equal(queued.length, 1);
      assert.equal(checkpointFailures.reviewCheckpointFailureFor(queued[0]!.window as Parameters<typeof remember>[0]), queued[0]!.detail);
      // The next start is admitted, never re-captures for this window, and
      // does not repeat the transition warning.
      const warningCount = f.warnings.length;
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      assert.equal(attempts.mock.callCount(), 1, "no re-arm or rebase before settlement");
      assert.equal(f.warnings.length, warningCount);
      assert.deepEqual((await f.restored())!.state.reviewWindow!.baseline, before.baseline);
      assert.deepEqual(f.modelInputs, []);
      assert.equal(await readFile(f.configPath, "utf8"), diskBefore);
    } finally { await f.dispose(); }
  });
}

// #803: input can open a baseline-less window before it arms. A fallback Off
// settings failure in that interval queues the failure; arming must honor it
// and never capture a late baseline for the window declared unreviewed.
test("fallback Off settings failure does not re-arm a window opened by input", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: false }, false);
  try {
    await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "user", text: "change SCRIPT" }, f.rt.ctx);
    const capture = checkpoints.captureReviewCheckpoint;
    let attempts = 0;
    mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) =>
      ++attempts === 1
        ? { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected settings failure" }
        : capture(...args));
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(attempts, 1, "the settings transition attempted one capture for the open window");
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    assert.equal(attempts, 1, "arming must not retry the failed settings capture");
    assert.equal((await f.restored())!.state.reviewWindow!.baseline, undefined);
    assert.equal(f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn")).length, 1);
    // A queued triggering message re-arms the same run before settlement.
    await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
    await trigger(f.rt.hooks, "message_start", { type: "message_start",
      message: { role: "custom", customType: "pi-review-background-ready", content: "background work ready" } }, f.rt.ctx);
    assert.equal(attempts, 1, "still no late capture for the same window before settlement");
    await f.writeScript("UNREVIEWED_AFTER_SETTINGS_FAILURE\n");
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
    assert.equal((await f.restored())!.state.reviewWindow, undefined, "settlement closes the disabled window without review");
    // The next fresh prompt opens a new window and captures normally.
    await f.start("fresh prompt");
    assert.equal(attempts, 2);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    assert.equal(f.warnings.filter((warning) => warning.startsWith("WARNING: Review disabled for this turn")).length, 1);
    assert.deepEqual(f.modelInputs, []);
  } finally { await f.dispose(); }
});

test("Primary Tools only → Tools + workspace changes with no open window attempts no record; the next fresh prompt captures", async () => {
  for (const enabled of [true, false]) {
    const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: enabled }, false);
    try {
      assert.equal((await f.restored())?.state.reviewWindow, undefined);
      const capture = checkpoints.captureReviewCheckpoint;
      const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => capture(...args));
      const queued = mock.method(checkpointFailures, "rememberReviewCheckpointFailure");
      await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
      assert.equal(attempts.mock.callCount(), 0, "no unnecessary capture attempt");
      assert.equal(queued.mock.callCount(), 0);
      assert.match(f.warnings.at(-1)!, /Primary evidence method changed: Tools only → Tools \+ workspace changes\. No review window is open; the next prompt captures a new snapshot baseline\./);
      assert.equal((await f.restored())?.state.reviewWindow, undefined, "no invented work or window");
      assert.deepEqual(await rawRecordDirectories(f.cwd), [], "no attempted record");
      await f.start();
      assert.equal(attempts.mock.callCount(), 1);
      assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
      assert.deepEqual(f.modelInputs, []);
    } finally { await f.dispose(); }
  }
});

test("Tools only → Tools + workspace changes acquisition fallback keeps retained work and applies Tools only for the session without retry", async () => {
  const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: true }, false);
  try {
    await f.start();
    await f.writeScript("RETAIN_WHILE_DISABLING\n");
    await f.end();
    const count = (await f.restored())!.state.reviewWindow!.evidence.events.length;
    const diskBefore = await readFile(f.configPath, "utf8");
    const failed = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    const queued = mock.method(checkpointFailures, "rememberReviewCheckpointFailure");
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.equal(failed.mock.callCount(), 1);
    assert.equal(queued.mock.callCount(), 1, "the originating failure is queued for the retained window");
    assert.match(String(queued.mock.calls[0]!.arguments[1]), /snapshot baseline capture failed \(patch_too_large\): no detail$/);
    assert.match(f.warnings.at(-1)!, /Cause: Primary Tools only → Tools \+ workspace changes snapshot baseline capture failed \(patch_too_large\): no detail\./);
    assert.match(f.warnings.at(-1)!, /No snapshot coverage is available/);
    queued.mock.restore();
    const fallback = (await f.restored())!.state.reviewWindow!;
    assert.equal(fallback.evidence.events.length, count);
    assert.ok(fallback.baseline?.kind === "tool" && fallback.baseline.fallback);
    assert.match(f.warnings.at(-1)!, /preference changed: Tools only → Tools \+ workspace changes, but a new snapshot baseline could not be acquired/);
    assert.match(f.warnings.at(-1)!, /Tools only \(snapshot-failure fallback\)/);
    assert.match(f.warnings.at(-1)!, /rest of this session; snapshot capture is not retried/);
    assert.doesNotMatch(f.warnings.at(-1)!, /RESET|will be retried/);
    assert.doesNotMatch(f.warnings.join("\n"), REVIEWER_PROSE);
    assert.deepEqual(f.modelInputs, []);
    assert.equal(await readFile(f.configPath, "utf8"), diskBefore);
    failed.mock.restore();
    const capture = checkpoints.captureReviewCheckpoint;
    const retries = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => capture(...args));
    await f.start("continued work with snapshot preference");
    await f.writeScript("CONTINUED_RETAINED_WORK\n");
    await f.end();
    assert.equal(retries.mock.callCount(), 0, "a repaired workspace is not re-captured this session");
    const continued = (await f.restored())!.state.reviewWindow!;
    assert.ok(continued.baseline?.kind === "tool" && continued.baseline.fallback);
    assert.equal(continued.evidence.events.length, count + 2);
    assert.doesNotMatch(f.warnings.join("\n"), /Snapshot capture recovered/);
    // Conservative while explicit re-selection semantics are undecided: a
    // later explicit Tools only → Tools + workspace changes apply in this
    // session does not retry capture either.
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.match(f.warnings.at(-1)!, /CURRENT Primary collected evidence was RESET/);
    await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
    assert.match(f.warnings.at(-1)!, /already fell back to Tools only.*not retried automatically.*\/review-clear/);
    assert.equal(retries.mock.callCount(), 0);
    assert.deepEqual(f.modelInputs, []);
  } finally { await f.dispose(); }
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function atBarrier(promise: Promise<void>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out at ${label}`)), 10_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

test("settings applied during owned pre-review persistence cannot change that review's captured evidence policy", async () => {
  const f = await fixture();
  const entered = gate(), release = gate(), deferred = gate();
  let ending: Promise<void> | undefined;
  let changing: Promise<void> | undefined;
  try {
    await f.start();
    await f.writeScript("PRE_REVIEW_PERSISTENCE_BARRIER\n");
    const originalSave = SessionStateStore.prototype.save;
    let blocked = false;
    mock.method(SessionStateStore.prototype, "save", async function(this: SessionStateStore, ...args: Parameters<SessionStateStore["save"]>) {
      if (args[0].reviewInProgress && !blocked) {
        blocked = true;
        entered.resolve();
        await release.promise;
      }
      return originalSave.apply(this, args);
    });
    const notify = f.rt.ctx.ui.notify;
    mock.method(f.rt.ctx.ui, "notify", (message: string, type?: unknown) => {
      if (message.includes("pending until the running review settles")) deferred.resolve();
      return (notify as (message: string, type?: unknown) => number)(message, type);
    });
    ending = f.end();
    await atBarrier(entered.promise, "pre-review save");
    changing = f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Save changes"]);
    await atBarrier(deferred.promise, "deferred policy warning");
    assert.doesNotMatch(f.warnings.join("\n"), /collected evidence was RESET/);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    release.resolve();
    await Promise.all([ending, changing]);
    const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
    const metadata = JSON.parse(await readFile(join(bundle, "reviews/0001/metadata.json"), "utf8"));
    assert.equal(metadata.evidenceMethod, "snapshot");
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 2);
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "tool");
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 0);
    assert.equal(f.warnings.filter((notice) => notice.includes("collected evidence was RESET")).length, 1);
  } finally {
    release.resolve();
    await Promise.allSettled([ending, changing].filter((promise): promise is Promise<void> => promise !== undefined));
    await f.dispose();
  }
});

for (const stage of ["persist", "warning"] as const) {
  test(`an incomplete Primary transition retries ${stage} and blocks work without resetting later evidence again`, async () => {
    const f = await fixture();
    let fail = true;
    try {
      await f.start();
      await f.writeScript("BEFORE_EXPLICIT_RESET\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      const issuedInput = { path: "SCRIPT", content: "AFTER_ONCE_ONLY_RESET\n" };
      await trigger(f.rt.hooks, "tool_call", { toolName: "write", input: issuedInput }, f.rt.ctx);
      if (stage === "persist") {
        const save = SessionStateStore.prototype.save;
        mock.method(SessionStateStore.prototype, "save", async function(this: SessionStateStore, ...args: Parameters<SessionStateStore["save"]>) {
          if (fail && args[0].reviewWindow?.baseline?.kind === "tool") throw new Error("injected transition persist failure");
          return save.apply(this, args);
        });
      } else {
        const notify = f.rt.ctx.ui.notify;
        mock.method(f.rt.ctx.ui, "notify", (message: string, type?: unknown) => {
          if (fail && message.includes("collected evidence was RESET")) throw new Error("injected transition warning failure");
          return (notify as (message: string, type?: unknown) => number)(message, type);
        });
      }
      await assert.rejects(f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]), /injected transition/);
      // An already-admitted write can complete after the reset, but a new
      // tool call must be blocked until mandatory completion succeeds.
      await writeFile(join(f.cwd, "SCRIPT"), issuedInput.content);
      await trigger(f.rt.hooks, "tool_result", { toolName: "write", input: issuedInput,
        result: { content: [{ type: "text", text: "completed AFTER_ONCE_ONLY_RESET" }] },
      }, f.rt.ctx);
      await assert.rejects(f.writeScript("BLOCKED_NEW_TOOL\n"), /injected transition/);
      assert.equal(await readFile(join(f.cwd, "SCRIPT"), "utf8"), issuedInput.content);
      await assert.rejects(trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx), /injected transition/);
      // agent_end persists turn bookkeeping separately from the automatic
      // review boundary. Its failed write must still be refused.
      const ended = trigger(f.rt.hooks, "agent_end", { cwd: f.cwd }, f.rt.ctx);
      if (stage === "persist") await assert.rejects(ended, /injected transition persist failure/);
      else await ended;
      await trigger(f.rt.hooks, "agent_settled", { cwd: f.cwd }, f.rt.ctx);
      assert.match(f.rt.notices.join("\n"), /automatic review failed.*injected transition.*not reviewed/);
      assert.equal(await readFile(f.calls, "utf8"), "1", "no review may run before mandatory completion succeeds");
      assert.equal(f.warnings.filter((notice) => notice.includes("collected evidence was RESET")).length, 0);
      fail = false;
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.end();
      const window = (await f.restored())!.state.reviewWindow!;
      assert.equal(window.evidence.events.length, 1);
      assert.equal(window.evidence.events[0]!.phase, "tool_result");
      assert.match(window.evidence.events[0]!.detail!, /AFTER_ONCE_ONLY_RESET/);
      assert.equal(f.warnings.filter((notice) => notice.includes("collected evidence was RESET")).length, 1);
      await f.settings(["Save changes"]);
      assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 1);
      assert.equal(f.warnings.filter((notice) => notice.includes("collected evidence was RESET")).length, 1);
    } finally { fail = false; await f.dispose(); }
  });
}

// #803: an optional response checkpoint failure during capped /review-continue
// never throws out of the command or fabricates a pass. On keeps the current
// tool evidence and Tools only latches; Off warns and continues the requested
// correction without a substitute. Proven cancellation stays blocking.
for (const scenario of [
  "off", "off-rejection", "off-corrupt-retained-basis", "on", "storage", "cleanup", "integrity", "rejection", "corrupt-retained-basis", "cancelled",
] as const) {
  const fallbackOn = !scenario.startsWith("off");
  test(`capped /review-continue ${scenario}: response checkpoint failure preserves authority without a fabricated pass`, async () => {
    const f = await fixture({ snapshotFailureFallback: fallbackOn }, true, 1);
    try {
      let reviews = 0;
      mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
        reviews++;
        return { reviewerId: request.id, verdict: "needs_changes", summary: "CAP_REQUIRED_CORRECTION", findings: [] };
      });
      await f.start();
      await f.writeScript("CORRECTION_ONE\n");
      await f.end();
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.writeScript("CORRECTION_TWO\n");
      await f.end();
      assert.equal(reviews, 2);
      const before = (await f.restored())!.state;
      const beforeWindow = before.reviewWindow!;
      assert.ok(beforeWindow.lastCappedFollowUp);
      assert.equal(beforeWindow.correctionCycles, 1);
      assert.equal(beforeWindow.reviewHistory.at(-1)!.disposition, "sent_at_cap");
      const controller = new AbortController();
      const reason = scenario === "storage" ? "raw_checkpoint_failed" : scenario === "cleanup" ? "untracked_unreadable"
        : scenario === "integrity" ? "checkpoint_digest_mismatch" : scenario.endsWith("rejection") ? "rejected" : "patch_too_large";
      const capture = mock.method(checkpoints, "captureReviewCheckpoint", async () => {
        if (scenario === "cancelled") controller.abort(new Error("cancelled during continuation acquisition"));
        if (scenario.endsWith("rejection")) throw new Error("injected capture rejection");
        return scenario === "storage"
          ? { status: "failed" as const, reason: "raw_checkpoint_failed" as const, detail: "injected storage failure" }
          : scenario === "cleanup"
            ? { status: "failed" as const, reason: "untracked_unreadable" as const, detail: "unconfirmed cleanup" }
            : { status: "failed" as const, reason: scenario === "integrity" ? "checkpoint_digest_mismatch" as const : "patch_too_large" as const, evidenceCaptureFailure: true as const };
      });
      const corrupt = scenario.endsWith("corrupt-retained-basis");
      const load = corrupt ? mock.method(checkpoints, "loadReviewCheckpoint", async () => ({ status: "failed" as const, reason: "checkpoint_digest_mismatch" as const })) : undefined;
      const release = mock.method(checkpoints, "releaseReviewCheckpoint");
      const queued: string[] = [];
      const remember = checkpointFailures.rememberReviewCheckpointFailure;
      mock.method(checkpointFailures, "rememberReviewCheckpointFailure", (window: Parameters<typeof remember>[0], detail: string) => {
        queued.push(detail);
        return remember(window, detail);
      });
      const warningCount = f.warnings.length;
      const continuation = f.commands.get("review-continue")!("", { ...f.rt.ctx, signal: controller.signal });
      if (scenario === "cancelled") await assert.rejects(continuation, /response checkpoint capture failed \(patch_too_large\)/);
      else await continuation;
      load?.mock.restore();
      assert.equal(release.mock.callCount(), 0, "no historical or damaged record is released by the continuation");
      const after = (await f.restored())!.state;
      const afterWindow = after.reviewWindow!;
      // Never rebased over prior work and never reset: the retained bases and
      // current tool evidence are exactly as reviewed at the cap.
      assert.deepEqual(afterWindow.evidence, beforeWindow.evidence);
      assert.deepEqual(afterWindow.baseline, beforeWindow.baseline);
      assert.deepEqual(afterWindow.activeExchange!.baseline, beforeWindow.activeExchange!.baseline);
      assert.deepEqual(after.pendingModelDeliveries.slice(0, before.pendingModelDeliveries.length), before.pendingModelDeliveries);
      assert.equal(reviews, 2, "continuation authorization must not invoke a reviewer itself");
      const added = f.warnings.slice(warningCount);
      if (scenario === "cancelled") {
        assert.equal(afterWindow.lastCappedFollowUp, beforeWindow.lastCappedFollowUp);
        assert.equal(afterWindow.correctionCycles, beforeWindow.correctionCycles);
        assert.deepEqual(afterWindow.reviewHistory, beforeWindow.reviewHistory);
        assert.equal(after.pendingModelDeliveries.length, before.pendingModelDeliveries.length);
        assert.deepEqual(added, [], "a cancelled continuation warns, records and latches nothing");
        assert.deepEqual(queued, []);
        // Ordinary retry after cancellation captures and authorizes normally.
        capture.mock.restore();
        await f.commands.get("review-continue")!("", f.rt.ctx);
        const retried = (await f.restored())!.state.reviewWindow!;
        assert.equal(retried.lastCappedFollowUp, undefined);
        assert.equal(retried.activeExchange!.baseline?.kind, "checkpoint");
        assert.notDeepEqual(retried.activeExchange!.baseline, beforeWindow.activeExchange!.baseline);
        return;
      }
      assert.equal(afterWindow.lastCappedFollowUp, undefined);
      assert.equal(afterWindow.correctionCycles, 0);
      assert.equal(afterWindow.activeExchange!.reviewResponseMode, "correction");
      assert.equal(afterWindow.reviewHistory.at(-1)!.disposition, "held_then_sent");
      assert.equal(afterWindow.reviewHistory.at(-1)!.verdict, "needs_changes", "outstanding findings stay unresolved");
      assert.equal(added.length, 1);
      assert.match(added[0]!, new RegExp(`Cause: response checkpoint capture failed \\(${reason}\\)`));
      if (corrupt) assert.match(added[0]!, /not used as review evidence and is retained unchanged: continuation basis verification failed \(checkpoint_digest_mismatch\)/);
      assert.doesNotMatch(added[0]!, REVIEWER_PROSE);
      if (fallbackOn) {
        assert.match(added[0]!, /^Primary \/review-continue: WARNING: Review evidence method: Tools only \(snapshot-failure fallback\)/);
        assert.match(added[0]!, /\/review-clear/);
      } else {
        assert.match(added[0]!, /^WARNING: Primary \/review-continue: .*snapshot-failure fallback is Off/);
        assert.doesNotMatch(added[0]!, /Tools only \(snapshot-failure fallback\)/);
      }
      assert.equal(queued.length, 1, "the originating failure is queued once for the shared settlement");
      assert.match(queued[0]!, new RegExp(`^response checkpoint capture failed \\(${reason}\\)`));
      assert.doesNotMatch(JSON.stringify(after), /injected/, "the queued failure is runtime-only, not persisted");
      // #465: the warning is local only; the authorization carries only the
      // capped correction follow-up to the model, sent and persisted alike.
      const authorization = f.rt.sent.at(-1)!.message;
      assert.match(authorization, /correction authorization for the implementing model/);
      assert.doesNotMatch(authorization, /WARNING|snapshot-failure fallback|\/review-clear/);
      assert.equal(after.pendingModelDeliveries.at(-1)!.message, authorization);
      assert.equal(after.pendingModelDeliveries.at(-1)!.kind, "review_authorization");
      assert.equal(after.pendingModelDeliveries.at(-1)!.status, "delivered");
      assert.deepEqual(f.modelInputs, []);
      // The subsequent correction activity under the same window.
      const capturesBefore = capture.mock.callCount();
      const sentBefore = f.rt.sent.length;
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.writeScript("CORRECTION_THREE\n");
      // Off: the shared settlement owns whether the unavailable evidence skips
      // or blocks the review; either way it is never a substitute or a pass.
      const settlementError = await f.end().then(() => undefined, (error: unknown) => error);
      if (fallbackOn) assert.equal(settlementError, undefined);
      else if (settlementError) assert.match(String(settlementError), /acquisition failed|injected capture rejection/);
      const settled = (await f.restored())!.state.reviewWindow;
      const transmissions = f.rt.sent.slice(sentBefore).map((entry) => entry.message).join("\n");
      if (fallbackOn) {
        // Tools only for the rest of the session: no capture retry, and the
        // correction is reviewed with the disclosed fallback evidence.
        assert.equal(capture.mock.callCount(), capturesBefore, "no snapshot retry after the session fallback");
        assert.equal(reviews, 3);
        assert.match(transmissions, /Tools only \(snapshot-failure fallback\)/);
        assert.equal(settled!.reviewHistory.at(-1)!.verdict, "needs_changes");
      } else {
        // No Tools only substitute ever runs for the Off correction.
        assert.equal(reviews, 2);
        assert.doesNotMatch(transmissions, /Tools only/);
        assert.notEqual(settled?.reviewHistory.at(-1)?.verdict, "pass");
      }
      assert.deepEqual(f.modelInputs, []);
    } finally { await f.dispose(); }
  });
}

test("capped continuation after a session fallback stays Tools only without retry; outstanding corrections stay unresolved", async () => {
  const f = await fixture({ snapshotFailureFallback: true }, true, 1);
  try {
    let reviews = 0;
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews++;
      return { reviewerId: request.id, verdict: "needs_changes", summary: "CORRECTION_STILL_REQUIRED", findings: [] };
    });
    const failure = mock.method(checkpoints, "captureReviewCheckpoint", async () => ({ status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const }));
    await f.start();
    await f.writeScript("FIRST_TOOL_CORRECTION\n");
    await f.end();
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("SECOND_TOOL_CORRECTION\n");
    await f.end();
    assert.equal(failure.mock.callCount(), 1);
    const before = (await f.restored())!.state.reviewWindow!;
    assert.ok(before.lastCappedFollowUp);
    assert.equal(before.baseline!.kind, "tool");
    failure.mock.restore();
    const capture = checkpoints.captureReviewCheckpoint;
    const retries = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => capture(...args));
    const warningCount = f.warnings.length;
    await f.commands.get("review-continue")!("", f.rt.ctx);
    const after = (await f.restored())!.state.reviewWindow!;
    assert.ok(after.baseline?.kind === "tool" && after.baseline.fallback);
    const response = after.activeExchange!.baseline;
    assert.ok(response?.kind === "tool" && response.fallback);
    assert.deepEqual(after.evidence, before.evidence);
    assert.equal(after.activeExchange!.reviewResponseMode, "correction");
    assert.equal(after.correctionCycles, 0);
    assert.equal(after.lastCappedFollowUp, undefined);
    assert.equal(reviews, 2);
    assert.equal(f.warnings.length, warningCount, "no repeated fallback warning");
    // #461: a response turn without new tool evidence is not reviewed and the
    // correction stays outstanding; the next tool turn still validates it.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.end();
    assert.equal(reviews, 2);
    assert.equal((await f.restored())!.state.reviewWindow!.reviewHistory.at(-1)!.verdict, "needs_changes");
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await f.writeScript("THIRD_TOOL_CORRECTION\n");
    await f.end();
    assert.equal(reviews, 3);
    assert.match(f.rt.sent.at(-1)!.message, /Tools only \(snapshot-failure fallback\)/);
    assert.equal(retries.mock.callCount(), 0);
    assert.deepEqual(f.modelInputs, []);
  } finally { await f.dispose(); }
});

// #1212: at the correction cap the user's next prompt continues the correction,
// exactly as /review-continue does. These cases observe what each later review
// does with the correction, never how the continuation reaches the model.
const CAP_CYCLES = 2;
const CAPPED_PROMPT = "Fix the remaining issue";
const CONTINUED_FEEDBACK = "feedback held at the correction cap, then sent for correction";
const FULL_BUDGET = [...Array<string>(CAP_CYCLES).fill("correction"), "deferred"];

/** Drive the real automatic path to its cap; every review reports a new numbered finding. */
async function cappedSession(onReview?: (f: Awaited<ReturnType<typeof fixture>>, review: number) => Promise<void>) {
  const f = await fixture({}, true, CAP_CYCLES);
  const reviews: string[] = [];
  let edits = 0;
  /** One edit and settlement in the current run: what the review did with its findings. */
  const correct = async () => {
    const [sent, reviewed] = [f.rt.sent.length, reviews.length];
    await f.writeScript(`CAPPED_EDIT_${++edits}\n`);
    await f.end();
    assert.equal(reviews.length, reviewed + 1, "the correction is reviewed exactly once");
    const transmission = f.rt.sent.slice(sent).map((entry) => entry.message).join("\n");
    assert.match(transmission, new RegExp(`FINDING_${reviews.length}\\b`));
    return /Action: Review found blocking issues/.test(transmission) ? "correction"
      : /automatic correction is deferred/.test(transmission) ? "deferred" : transmission;
  };
  const userRun = () => trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd, messageType: "user" }, f.rt.ctx);
  /** Correct in the current run, then in automatic runs, until correction stops. */
  const correctUntilStopped = async () => {
    const outcomes = [await correct()];
    while (outcomes.at(-1) === "correction" && outcomes.length < 2 * FULL_BUDGET.length) {
      await userRun();
      outcomes.push(await correct());
    }
    return outcomes;
  };
  try {
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews.push(request.prompt);
      const review = reviews.length;
      await onReview?.(f, review);
      return { reviewerId: request.id, verdict: "needs_changes", summary: `SUMMARY_${review}`,
        findings: [{ severity: "blocking", file: "SCRIPT", line: 1, issue: `FINDING_${review}`, recommendation: "correct it" }] };
    });
    await f.start("ORIGINAL_REQUEST");
    assert.deepEqual(await correctUntilStopped(), FULL_BUDGET, "automatic correction stops at the cap");
    assert.equal(f.rt.notices.filter((notice) => /automatic correction cap reached/.test(notice)).length, 1);
    return { f, reviews, correctUntilStopped, userRun };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

/** The later review still judges the original work against the outstanding findings. */
function assertOutstandingContext(prompt: string) {
  assert.match(prompt, /ORIGINAL_REQUEST/);
  assert.match(prompt, new RegExp(`FINDING_${FULL_BUDGET.length}\\b`), "the capped finding stays outstanding");
  assert.match(prompt, /-BEFORE_SCRIPT/, "the original baseline is kept");
  assert.ok(prompt.includes(CONTINUED_FEEDBACK), "the capped feedback is recorded as sent for correction");
}

for (const source of ["interactive", "user"] as const) {
  test(`#1212 the next ${source} prompt after the cap resumes correction with a full budget`, async () => {
    const { f, reviews, correctUntilStopped, userRun } = await cappedSession();
    try {
      // The capped transmission starts its own run, which stops without corrections.
      await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "extension", text: f.rt.sent.at(-1)!.message }, f.rt.ctx);
      await userRun();
      await f.end();
      assert.equal(reviews.length, FULL_BUDGET.length);

      await trigger(f.rt.hooks, "input", { cwd: f.cwd, source, text: CAPPED_PROMPT }, f.rt.ctx);
      await userRun();
      assert.equal(reviews.length, FULL_BUDGET.length, "the prompt itself starts no review");
      assert.deepEqual(await correctUntilStopped(), FULL_BUDGET, "the whole window budget is available again");
      const continued = reviews[FULL_BUDGET.length]!;
      assertOutstandingContext(continued);
      assert.ok(continued.includes(CAPPED_PROMPT), "the reviewer sees the new instruction");
    } finally { await f.dispose(); }
  });
}

test("#1212 /review-continue after the cap resumes the same correction without new instructions", async () => {
  const { f, reviews, correctUntilStopped, userRun } = await cappedSession();
  try {
    await f.commands.get("review-continue")!("", f.rt.ctx);
    await userRun();
    assert.deepEqual(await correctUntilStopped(), FULL_BUDGET);
    const continued = reviews[FULL_BUDGET.length]!;
    assertOutstandingContext(continued);
    assert.doesNotMatch(continued, /Additional user guidance/);
  } finally { await f.dispose(); }
});

test("#1212 /review-clear after the cap starts over instead of continuing the correction", async () => {
  const { f, reviews, correctUntilStopped } = await cappedSession();
  try {
    await f.commands.get("review-clear")!("", f.rt.ctx);
    await f.start(CAPPED_PROMPT);
    assert.deepEqual(await correctUntilStopped(), FULL_BUDGET);
    const fresh = reviews[FULL_BUDGET.length]!;
    assert.ok(fresh.includes(CAPPED_PROMPT));
    assert.doesNotMatch(fresh, /ORIGINAL_REQUEST|FINDING_\d|-BEFORE_SCRIPT/);
    assert.match(fresh, new RegExp(`-CAPPED_EDIT_${FULL_BUDGET.length}\\b`), "the baseline is the workspace at the clear");
  } finally { await f.dispose(); }
});

// A run nobody typed is never the user's decision to continue, even when its
// text matches what a user would say.
for (const [activity, customType] of [
  ["a background shell notification", "pi-review-bg-shell"],
  ["a background-ready wake", "pi-review-background-ready"],
  ["a subtask completion", "pi-review-subtask-event"],
  ["a model-generated follow-up", undefined],
] as const) {
  test(`#1212 ${activity} after the cap does not authorize more correction`, async () => {
    const { f, reviews, correctUntilStopped, userRun } = await cappedSession();
    try {
      if (customType) {
        // Pi 1.2 order for an idle triggering custom message.
        const message = { role: "custom", customType, content: CAPPED_PROMPT, display: true };
        await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd, messageType: "custom", message }, f.rt.ctx);
        await trigger(f.rt.hooks, "agent_start", { type: "agent_start" }, f.rt.ctx);
        await trigger(f.rt.hooks, "message_start", { type: "message_start", message }, f.rt.ctx);
      } else {
        await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "extension", text: CAPPED_PROMPT }, f.rt.ctx);
        await userRun();
      }
      assert.deepEqual(await correctUntilStopped(), ["deferred"], "the exhausted budget stays exhausted");
      assert.ok(!reviews.at(-1)!.includes(CONTINUED_FEEDBACK));
    } finally { await f.dispose(); }
  });
}

// Input typed during a settlement is held, then resent by the extension. Only
// input typed once the cap was reached can answer it.
test("#1212 user input held from just after the cap resumes correction", async () => {
  const held: Array<Promise<unknown[]>> = [];
  const hold = (f: Awaited<ReturnType<typeof fixture>>) => {
    held.push(triggerResults(f.rt.hooks, "input", { cwd: f.cwd, source: "interactive", text: CAPPED_PROMPT }, f.rt.ctx));
  };
  const { f, correctUntilStopped, userRun } = await cappedSession(async (owned, review) => {
    if (review !== FULL_BUDGET.length) return;
    const notify = owned.rt.ctx.ui.notify as (message: string, type?: unknown) => unknown;
    owned.rt.ctx.ui.notify = ((message: string, type?: unknown) => {
      const result = notify(message, type);
      if (/automatic correction cap reached/.test(message)) hold(owned);
      return result;
    }) as typeof owned.rt.ctx.ui.notify;
  });
  try {
    assert.deepEqual(await Promise.all(held), [[{ action: "handled" }]], "the input was held by the settlement");
    assert.equal(f.rt.sent.filter((entry) => entry.message === CAPPED_PROMPT).length, 1, "and released once");
    await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "extension", text: CAPPED_PROMPT }, f.rt.ctx);
    await userRun();
    assert.deepEqual(await correctUntilStopped(), FULL_BUDGET);
  } finally { await f.dispose(); }
});

// #1220 (supersedes the #1212 "before the cap" hold): confirmed input typed
// while the capping review is still unfinished interrupts it. Nothing reaches
// the cap, the input is released once, and because it arrived before any cap
// it cannot renew the budget: the next settled verdict is the deferred one.
test("#1212/#1220 user input typed before the capping verdict interrupts it and does not resume correction", async () => {
  const f = await fixture({}, true, CAP_CYCLES);
  try {
    const reviews: string[] = [];
    const held: Array<Promise<unknown[]>> = [];
    const signals: Array<AbortSignal | undefined> = [];
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews.push(request.prompt);
      const review = reviews.length;
      signals.push(request.signal);
      if (review === FULL_BUDGET.length) {
        held.push(triggerResults(f.rt.hooks, "input", { cwd: f.cwd, source: "interactive", text: CAPPED_PROMPT }, f.rt.ctx));
        await held[0];
      }
      return { reviewerId: request.id, verdict: "needs_changes", summary: `SUMMARY_${review}`,
        findings: [{ severity: "blocking", file: "SCRIPT", line: 1, issue: `FINDING_${review}`, recommendation: "correct it" }] };
    });
    const capNotices = () => f.rt.notices.filter((notice) => /automatic correction cap reached/.test(notice)).length;
    const userRun = () => trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd, messageType: "user" }, f.rt.ctx);
    let edits = 0;
    const correct = async () => {
      const sent = f.rt.sent.length;
      await f.writeScript(`CAPPED_EDIT_${++edits}\n`);
      await f.end();
      const transmission = f.rt.sent.slice(sent).map((entry) => entry.message).join("\n");
      return /Action: Review found blocking issues/.test(transmission) ? "correction"
        : /automatic correction is deferred/.test(transmission) ? "deferred" : transmission;
    };
    await f.start("ORIGINAL_REQUEST");
    const outcomes = [await correct()];
    while (outcomes.length < CAP_CYCLES) { await userRun(); outcomes.push(await correct()); }
    assert.deepEqual(outcomes, FULL_BUDGET.slice(0, CAP_CYCLES));

    await userRun();
    const beforeInterrupted = f.rt.sent.length;
    assert.equal(await correct(), CAPPED_PROMPT, "only the held input is sent; no verdict feedback");
    assert.deepEqual(await Promise.all(held), [[{ action: "handled" }]], "the input was held by the settlement");
    assert.equal(signals[FULL_BUDGET.length - 1]?.aborted, true, "the unfinished capping reviewer was interrupted");
    assert.deepEqual(f.rt.sent.slice(beforeInterrupted).map((entry) => entry.message), [CAPPED_PROMPT], "and released once");
    assert.equal(capNotices(), 0, "the interrupted review never reached the cap");
    assert.match(f.rt.notices.join("\n"), /automatic review interrupted by new user input; no verdict was recorded/);
    assert.doesNotMatch(f.rt.notices.join("\n"), /review cancelled|were dropped/);

    // Pi echoes the released follow-up as extension input; its run is reviewed
    // with the outstanding work and the spent budget stays spent.
    await trigger(f.rt.hooks, "input", { cwd: f.cwd, source: "extension", text: CAPPED_PROMPT }, f.rt.ctx);
    await userRun();
    assert.equal(await correct(), "deferred");
    assert.equal(capNotices(), 1);
    const resumed = reviews.at(-1)!;
    assert.equal(reviews.length, FULL_BUDGET.length + 1);
    assert.ok(resumed.includes(CAPPED_PROMPT), "the later review sees the redirecting input");
    assert.match(resumed, /ORIGINAL_REQUEST/);
    assert.match(resumed, /-BEFORE_SCRIPT/, "the original baseline is kept across the interruption");
    assert.match(resumed, new RegExp(`\\+CAPPED_EDIT_${FULL_BUDGET.length + 1}\\b`));
    assert.match(resumed, new RegExp(`FINDING_${CAP_CYCLES}\\b`), "the last recorded finding stays outstanding");
    assert.doesNotMatch(resumed, new RegExp(`FINDING_${FULL_BUDGET.length}\\b`), "the interrupted review recorded nothing");
    assert.equal(f.rt.sent.filter((entry) => entry.message === CAPPED_PROMPT).length, 1, "never sent twice");
  } finally { await f.dispose(); }
});

test("#1212 a repeated no-progress stop is not a cap: the next prompt keeps the spent budget", async () => {
  const f = await fixture({}, true, 1);
  try {
    let reviews = 0;
    mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
      reviews++;
      return { reviewerId: request.id, verdict: "needs_changes", summary: "SAME", findings: [
        { severity: "blocking", file: "SCRIPT", line: 1, issue: "SAME_FINDING", recommendation: "correct it" }] };
    });
    const capNotices = () => f.rt.notices.filter((notice) => /automatic correction cap reached/.test(notice)).length;
    await f.start();
    await f.writeScript("FIRST_EDIT\n");
    await f.end();
    // Reading alone earns the correction a review but shows no progress.
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_call", { toolCallId: "discovery", toolName: "read", input: { path: "SCRIPT" } }, f.rt.ctx);
    await f.end();
    assert.equal(reviews, 2);
    assert.match(f.rt.notices.join("\n"), /repeated changes requested with no new correction evidence/);
    assert.equal(capNotices(), 0);

    await f.start(CAPPED_PROMPT);
    await f.writeScript("SECOND_EDIT\n");
    await f.end();
    assert.equal(reviews, 3);
    assert.equal(capNotices(), 1, "the one spent cycle still counts toward the cap");
    assert.match(f.rt.sent.at(-1)!.message, /automatic correction is deferred/);
  } finally { await f.dispose(); }
});

test("#1414 Pi correction progress ignores successful reads and counts failed reads, shell calls and writes", async () => {
  for (const { name, input, isError, progress } of [
    { name: "read", input: { path: "SCRIPT" }, isError: false, progress: false },
    { name: "read", input: { path: "SCRIPT" }, isError: true, progress: true },
    { name: "bash", input: { command: "git status" }, isError: false, progress: true },
    { name: "write", input: { path: "SCRIPT", content: "FIRST_EDIT\n" }, isError: false, progress: true },
  ]) {
    const f = await fixture();
    try {
      let reviews = 0;
      mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> => {
        reviews++;
        return { reviewerId: request.id, verdict: "needs_changes", summary: "SAME", findings: [
          { severity: "blocking", file: "SCRIPT", line: 1, issue: "SAME_FINDING", recommendation: "correct it" }] };
      });
      await f.start();
      await f.writeScript("FIRST_EDIT\n");
      await f.end();
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      const call = { toolCallId: "correction", toolName: name, input };
      await trigger(f.rt.hooks, "tool_call", call, f.rt.ctx);
      await trigger(f.rt.hooks, "tool_result", { ...call, content: [{ type: "text", text: "output" }], isError }, f.rt.ctx);
      await f.end();
      const label = `${name} isError=${isError}`;
      assert.equal(reviews, 2, `${label}: still reviewed`);
      assert.equal(f.rt.notices.some((notice) => /repeated changes requested with no new correction evidence/.test(notice)),
        !progress, label);
    } finally { await f.dispose(); }
  }
});

// #803: releasing the unused settings checkpoint is warning-only; a failed
// release never blocks the deferred transition or the owned review.
for (const releaseOutcome of ["released", "release-failed"] as const) {
test(`disabling releases an unused capture when automatic review acquires ownership during capture (${releaseOutcome})`, async () => {
  const f = await fixture({ primaryToolOnly: true });
  const captured = gate(), releaseCapture = gate(), owned = gate();
  let changing: Promise<void> | undefined;
  let ending: Promise<void> | undefined;
  try {
    await f.start();
    await f.writeScript("TOOL_WORK_DURING_DISABLE_CAPTURE\n");
    const capture = checkpoints.captureReviewCheckpoint;
    const release = checkpoints.releaseReviewCheckpoint;
    let held = false;
    let unused: checkpoints.ReviewCheckpointDescriptor | undefined;
    const released: checkpoints.ReviewCheckpointDescriptor[] = [];
    mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => {
      const result = await capture(...args);
      if (args[1].startsWith("policy-") && !held) {
        held = true;
        assert.equal(result.status, "ok");
        if (result.status === "ok") unused = result.value;
        captured.resolve();
        await releaseCapture.promise;
      }
      return result;
    });
    mock.method(checkpoints, "releaseReviewCheckpoint", async (...args: Parameters<typeof release>) => {
      released.push(args[1]);
      if (releaseOutcome === "release-failed" && args[1] === unused) return { status: "failed" as const, reason: "git_failed" as const, detail: "injected release failure" };
      return release(...args);
    });
    const beginOwned = reviewActivity.beginOwnedReviewActivity;
    mock.method(reviewActivity, "beginOwnedReviewActivity", () => {
      const token = beginOwned();
      owned.resolve();
      return token;
    });
    const reviews = require("../src/review") as typeof import("../src/review");
    const run = reviews.runReview;
    let observedOwnedBasis = false;
    mock.method(reviews, "runReview", async (input: Parameters<typeof run>[0]) => {
      assert.ok("kind" in input.before && input.before.kind === "tool");
      assert.equal(input.window!.baseline!.kind, "tool", "settings must not publish into the owned window");
      assert.equal(input.window!.activeExchange!.baseline!.kind, "tool");
      observedOwnedBasis = true;
      return run(input);
    });
    changing = f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", "Save changes"]);
    await atBarrier(captured.promise, "disable snapshot capture");
    assert.ok(unused);
    ending = f.end();
    await atBarrier(owned.promise, "automatic review ownership");
    assert.equal((await f.restored())!.state.reviewWindow!.baseline!.kind, "tool");
    releaseCapture.resolve();
    await Promise.all([changing, ending]);
    assert.equal(observedOwnedBasis, true);
    assert.equal(released.filter((descriptor) => descriptor === unused).length, 1);
    const scope = { scope: { agentDir: testAgentDir, sessionId: "primary-evidence" } };
    if (releaseOutcome === "release-failed") {
      assert.match(f.warnings.join("\n"), /WARNING: review gate: unused policy baseline release failed \(git_failed\): injected release failure; the unused snapshot record may remain/);
      // Owned test cleanup: this invocation positively owns the injected-leak record.
      assert.equal((await release(f.cwd, unused!, scope)).status, "ok");
    } else assert.doesNotMatch(f.warnings.join("\n"), /release failed/);
    const load = await checkpoints.loadReviewCheckpoint(f.cwd, unused!, scope);
    assert.notEqual(load.status, "ok", "the unused policy checkpoint must not leak");
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
    const metadata = JSON.parse(await readFile(join(bundle, "reviews/0001/metadata.json"), "utf8"));
    assert.equal(metadata.evidenceMethod, "tool-only");
    assert.match(f.warnings.join("\n"), /pending until the running review settles/);
    assert.doesNotMatch(f.warnings.join("\n"), /Primary evidence method changed: Tools only → Tools \+ workspace changes\./);
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    assert.match(f.warnings.at(-1)!, /Primary evidence method changed: Tools only → Tools \+ workspace changes\./);
    assert.equal((await f.restored())!.state.reviewWindow!.evidence.events.length, 2);
  } finally {
    releaseCapture.resolve();
    await Promise.allSettled([changing, ending].filter((promise): promise is Promise<void> => promise !== undefined));
    await f.dispose();
  }
});
}

test("initial fallback notification failure leaves initialization unarmed and retries the warning before work", async () => {
  const f = await fixture({ snapshotFailureFallback: true });
  let failWarning = true;
  try {
    let captureAttempts = 0;
    let warningAttempts = 0;
    mock.method(checkpoints, "captureReviewCheckpoint", async () => {
      captureAttempts++;
      return { status: "failed" as const, reason: "patch_too_large" as const, evidenceCaptureFailure: true as const };
    });
    const notify = f.rt.ctx.ui.notify;
    mock.method(f.rt.ctx.ui, "notify", (message: string, type?: unknown) => {
      if (message.includes("Review evidence method: Tools only (snapshot-failure fallback)")) {
        warningAttempts++;
        if (failWarning) throw new Error("injected initial fallback warning failure");
      }
      return (notify as (message: string, type?: unknown) => number)(message, type);
    });
    await assert.rejects(f.start(), /initial fallback warning failure/);
    await f.commands.get("review-now")!("", f.rt.ctx);
    assert.match(f.rt.notices.at(-1)!, /no active review window with a baseline/);
    const unarmed = (await f.restored())!.state.reviewWindow!;
    assert.equal(unarmed.baseline, undefined);
    assert.equal(unarmed.activeExchange?.baseline, undefined);
    assert.equal(warningAttempts, 1);
    assert.equal(f.warnings.length, 0);
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
    // Keep any observation that arrives while initialization is retryable.
    await trigger(f.rt.hooks, "tool_result", { toolName: "bash", input: { command: "echo retained observation" },
      result: { content: [{ type: "text", text: "RETAINED_WHILE_INITIALIZATION_FAILED" }] },
    }, f.rt.ctx);
    failWarning = false;
    await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
    const armed = (await f.restored())!.state.reviewWindow!;
    assert.ok(armed.baseline?.kind === "tool" && armed.baseline.fallback);
    assert.equal(armed.evidence.events.length, 1);
    assert.match(armed.evidence.events[0]!.detail!, /RETAINED_WHILE_INITIALIZATION_FAILED/);
    assert.equal(captureAttempts, 2, "retry must not reuse an undisclosed armed basis");
    assert.equal(warningAttempts, 2);
    assert.match(f.warnings.at(-1)!, /Tools only \(snapshot-failure fallback\)/);
    await f.writeScript("WORK_AFTER_MANDATORY_WARNING\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
  } finally { failWarning = false; await f.dispose(); }
});

// #462: the actual Primary prompt/evidence path over a real Git arm whose
// non-ignored untracked set cannot fit the default untracked budget. The
// oversized entry is sparse, and a test guard refuses any allocation of 64 MiB
// or more, so a missing size preflight fails here instead of exhausting memory.
for (const shape of ["single", "cumulative"] as const) {
  for (const initial of [true, false]) {
    for (const enabled of [false, true]) {
      test(`real arm ${shape} untracked over budget at ${initial ? "initial" : "settlement"} capture: fallback ${enabled ? "On reviews retained tool evidence" : initial ? "Off warns review disabled and continues unreviewed" : "Off warns and settles unreviewed"}`, async () => {
        const f = await fixture({ snapshotFailureFallback: enabled }, true, indexTestConfig.maxCorrectionCycles as number, async (stage, owned) => {
          if (stage === "beforeActivation") await initGitRepo(join(owned.root, "workspace"), { SCRIPT: "BEFORE_SCRIPT\n" });
        });
        const big = join(f.cwd, "z-big.bin");
        const bigReads: number[] = [];
        const largeAllocations: number[] = [];
        const outcomes: Array<{ status: string; reason?: string; evidenceCaptureFailure?: true }> = [];
        const oversize = async () => {
          // single: one entry over the cap; cumulative: each entry fits the
          // cap alone, but the second exceeds the budget the first leaves.
          if (shape === "cumulative") await writeFile(join(f.cwd, "a-small.txt"), "x".repeat(16));
          await writeFile(big, "");
          await truncate(big, shape === "single" ? DEFAULT_MAX_UNTRACKED_BYTES + 1 : DEFAULT_MAX_UNTRACKED_BYTES - 15);
          const alloc = Buffer.alloc.bind(Buffer);
          mock.method(Buffer, "alloc", (size: number, ...rest: unknown[]) => {
            if (size >= 64 * 1024 * 1024) { largeAllocations.push(size); throw new Error(`test refused ${size}-byte allocation`); }
            return (alloc as (...args: unknown[]) => Buffer)(size, ...rest);
          });
          const open = fsPromises.open;
          mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (String(args[0]) === big) {
              const read = handle.read.bind(handle) as (...forwarded: unknown[]) => Promise<unknown>;
              Object.assign(handle, { read: (...forwarded: unknown[]) => { bigReads.push(Number(forwarded[2])); return read(...forwarded); } });
            }
            return handle;
          });
          // Pass-through observation of the actual production capture result:
          // arming, and (#803) the separate settlement after-checkpoint.
          const capture = checkpoints.captureReviewCheckpoint;
          mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => {
            const outcome = await capture(...args);
            outcomes.push(outcome);
            return outcome;
          });
          const afterCapture = checkpoints.captureReviewAfterCheckpoint;
          mock.method(checkpoints, "captureReviewAfterCheckpoint", async (...args: Parameters<typeof afterCapture>) => {
            const outcome = await afterCapture(...args);
            outcomes.push(outcome);
            return outcome;
          });
        };
        try {
          if (initial) await oversize();
          else {
            await f.start();
            assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
          }
          if (initial && !enabled) {
            // #491: the reported scenario with explicit Off warns and continues
            // honestly unreviewed instead of throwing; limits stay enforced.
            await f.start();
            assert.equal(f.warnings.length, 1);
            assert.match(f.warnings[0]!, /^WARNING: Review disabled for this turn/);
            assert.match(f.warnings[0]!, /No snapshot coverage is available/);
            await f.writeScript("RETAINED_TOOL_WORK\n");
            await f.end();
            await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "no reviewer runs");
            assert.equal(f.rt.sent.length, 0, "no review transmission or pass");
            assert.deepEqual(f.modelInputs, []);
            assert.doesNotMatch(`${f.rt.notices.join("\n")}\n${f.warnings.join("\n")}`, /Tools only \(snapshot-failure fallback\)/);
            assert.equal((await f.restored())!.state.reviewWindow, undefined);
            assert.equal(outcomes.length, 1);
            assert.deepEqual([outcomes[0]!.status, outcomes[0]!.reason, outcomes[0]!.evidenceCaptureFailure], ["failed", "untracked_too_large", true]);
            assert.deepEqual(bigReads, [], "over-budget untracked bytes are never read");
            assert.deepEqual(largeAllocations, []);
            return;
          }
          if (initial) {
            await f.start();
            const baseline = (await f.restored())!.state.reviewWindow!.baseline;
            assert.ok(baseline?.kind === "tool" && baseline.fallback);
            assert.match(f.warnings.join("\n"), /Tools only \(snapshot-failure fallback\)/);
          }
          await f.writeScript("RETAINED_TOOL_WORK\n");
          if (!initial) await oversize();
          if (!enabled) {
            await f.end();
            await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/);
            assert.doesNotMatch(`${f.rt.notices.join("\n")}\n${f.warnings.join("\n")}`, /Tools only \(snapshot-failure fallback\)|review gate: (passed|reviewer failed|no changes)/);
            assert.match(f.warnings.at(-1)!, /^WARNING: Review disabled: review snapshot evidence was unavailable \(settlement_capture: untracked_too_large\)/);
            const window = (await f.restored())!.state.reviewWindow!;
            assert.equal(window.baseline?.kind, "checkpoint");
            assert.ok(window.evidence.events.length > 0, "blocked work keeps its retained tool evidence");
          } else {
            await f.end();
            assert.equal(await readFile(f.calls, "utf8"), "1", "the configured reviewer still runs; capture failure is not approval");
            assert.match(f.rt.sent[0]!.message, /Tools only \(snapshot-failure fallback\)/);
            assert.match(f.rt.sent[0]!.message, /CURRENT tool evidence was preserved, not reset/);
            const bundle = extractBundleDir(f.rt.sent[0]!.message, 1);
            assert.match(await readFile(join(bundle, "reviews/0001/side-effect.patch.diff"), "utf8"), /RETAINED_TOOL_WORK/);
            const metadata = JSON.parse(await readFile(join(bundle, "reviews/0001/metadata.json"), "utf8"));
            assert.equal(metadata.evidenceMethod, "tool-only-fallback");
            assert.equal(metadata.exactSnapshotReviewed, false);
            assert.match(await readFile(f.prompt, "utf8"), /RETAINED_TOOL_WORK/);
          }
          assert.ok(outcomes.length > 0);
          for (const outcome of outcomes) {
            assert.deepEqual([outcome.status, outcome.reason, outcome.evidenceCaptureFailure], ["failed", "untracked_too_large", true]);
          }
          assert.deepEqual(bigReads, [], "over-budget untracked bytes are never read");
          assert.deepEqual(largeAllocations, [], "no buffer is allocated for the entry that cannot fit");
        } finally { await f.dispose(); }
      });
    }
  }
}

// #465: the reported scenario over the actual Primary registration and a real
// Git arm. An eligible over-budget capture with fallback On is a LOCAL warning
// only; empty and read-only turns invoke no reviewer and no model turn, and
// Tools only applies for the rest of the session without capture retries.
// #1210: the arm failure itself is not reviewable work, so the window's first
// settlement is held to the same trigger as every later session-latched turn.
test("real arm over budget with fallback On: one local warning; initial and later empty/read-only turns run no reviewer; edits still review", async () => {
  const f = await fixture({ snapshotFailureFallback: true }, true, indexTestConfig.maxCorrectionCycles as number, async (stage, owned) => {
    if (stage === "beforeActivation") await initGitRepo(join(owned.root, "workspace"), { SCRIPT: "BEFORE_SCRIPT\n" });
  });
  const big = join(f.cwd, "z-big.bin");
  const bigReads: number[] = [];
  const largeAllocations: number[] = [];
  const outcomes: Array<{ status: string; reason?: string; evidenceCaptureFailure?: true }> = [];
  try {
    await writeFile(big, "");
    await truncate(big, DEFAULT_MAX_UNTRACKED_BYTES + 1);
    const alloc = Buffer.alloc.bind(Buffer);
    mock.method(Buffer, "alloc", (size: number, ...rest: unknown[]) => {
      if (size >= 64 * 1024 * 1024) { largeAllocations.push(size); throw new Error(`test refused ${size}-byte allocation`); }
      return (alloc as (...args: unknown[]) => Buffer)(size, ...rest);
    });
    const open = fsPromises.open;
    mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]) === big) {
        const read = handle.read.bind(handle) as (...forwarded: unknown[]) => Promise<unknown>;
        Object.assign(handle, { read: (...forwarded: unknown[]) => { bigReads.push(Number(forwarded[2])); return read(...forwarded); } });
      }
      return handle;
    });
    const capture = checkpoints.captureReviewCheckpoint;
    mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => {
      const outcome = await capture(...args);
      outcomes.push(outcome);
      return outcome;
    });
    // A normal response with no tool or file changes.
    await f.start("explain the build");
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0]!, /^WARNING: Review evidence method: Tools only \(snapshot-failure fallback\)/);
    assert.match(f.warnings[0]!, /rest of this session; snapshot capture is not retried/);
    assert.doesNotMatch(f.warnings[0]!, REVIEWER_PROSE);
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "a chat-only turn is not reviewed because its snapshot failed (#1210)");
    assert.equal(f.rt.sent.length, 0, "no review transmission");
    assert.equal(f.warnings.length, 1, "settlement repeats no warning");
    assert.deepEqual(f.modelInputs, [], "no custom/system model message or triggered turn");
    // A later, merely session-latched empty turn and a read-only turn.
    await f.start("explain the build again");
    await f.end();
    await f.start("inspect SCRIPT");
    await trigger(f.rt.hooks, "tool_call", { toolName: "read", input: { path: "SCRIPT" } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "read", input: { path: "SCRIPT" }, result: { content: [{ type: "text", text: "BEFORE_SCRIPT" }] } }, f.rt.ctx);
    await trigger(f.rt.hooks, "tool_result", { toolName: "read", input: { path: "MISSING" }, isError: true, result: { content: [{ type: "text", text: "ENOENT" }] } }, f.rt.ctx);
    await f.end();
    await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, "later latched turns obey #461");
    assert.equal(f.rt.sent.length, 0);
    // An actual edit reviews retained tool bytes with truthful fallback labels.
    await f.start("change SCRIPT");
    await f.writeScript("REAL_ARM_EDIT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1");
    const editMessage = f.rt.sent.at(-1)!.message;
    assert.match(editMessage, /Tools only \(snapshot-failure fallback\)/);
    assert.match(editMessage, /NOT certification of an exact workspace snapshot/);
    const editSequence = (await f.restored())!.state.reviewWindow!.reviewHistory.at(-1)!.sequence;
    const editDir = `reviews/${String(editSequence).padStart(4, "0")}`;
    const bundle = extractBundleDir(editMessage, editSequence);
    const side = await readFile(join(bundle, `${editDir}/side-effect.patch.diff`), "utf8");
    assert.match(side, /BEFORE_SCRIPT/);
    assert.match(side, /REAL_ARM_EDIT/);
    assert.doesNotMatch(await readFile(join(bundle, `${editDir}/patch.diff`), "utf8").catch(() => ""), /z-big\.bin/, "no fake full snapshot");
    const metadata = JSON.parse(await readFile(join(bundle, `${editDir}/metadata.json`), "utf8"));
    assert.equal(metadata.evidenceMethod, "tool-only-fallback");
    assert.equal(metadata.exactSnapshotReviewed, false);
    assert.equal(outcomes.length, 1, "only the first prompt attempted capture");
    assert.deepEqual([outcomes[0]!.status, outcomes[0]!.reason, outcomes[0]!.evidenceCaptureFailure], ["failed", "untracked_too_large", true]);
    assert.equal(f.warnings.filter((warning) => warning.includes("snapshot-failure fallback")).length, 1);
    assert.deepEqual(f.modelInputs, []);
    assert.deepEqual(bigReads, [], "over-budget untracked bytes are never read");
    assert.deepEqual(largeAllocations, []);
  } finally { await f.dispose(); }
});

// #465: /review-clear (and a new session) are the user reset boundaries for the
// session fallback. Clearing never captures by itself; the next prompt's
// ordinary capture tries the configured snapshot preference exactly once.
for (const outcome of ["success", "refail"] as const) {
  test(`/review-clear ends the session fallback; the next prompt retries capture once (${outcome})`, async () => {
    const f = await fixture({ snapshotFailureFallback: true });
    try {
      const diskBefore = await readFile(f.configPath, "utf8");
      let fail = true;
      const capture = checkpoints.captureReviewCheckpoint;
      const attempts = mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => fail
        ? { status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const }
        : capture(...args));
      const fallbackWarnings = () => f.warnings.filter((warning) => warning.includes("snapshot-failure fallback"));
      await f.start();
      await f.writeScript("LATCHED_EDIT\n");
      await f.end();
      for (const text of ["question one", "question two"]) { await f.start(text); await f.end(); }
      assert.equal(attempts.mock.callCount(), 1, "no retry while the session fallback applies");
      assert.equal(await readFile(f.calls, "utf8"), "1");
      assert.equal(fallbackWarnings().length, 1);
      assert.match(fallbackWarnings()[0]!, /Optional: \/review-clear .* next prompt try a snapshot again/);
      assert.doesNotMatch(f.rt.sent.map((entry) => entry.message).join("\n"), /\/review-clear/, "the retry hint is user-only");
      await f.commands.get("review-clear")!("", f.rt.ctx);
      assert.equal(attempts.mock.callCount(), 1, "/review-clear does not capture eagerly");
      fail = outcome === "refail";
      await f.start("after clear");
      assert.equal(attempts.mock.callCount(), 2, "exactly one next-prompt capture attempt");
      const baseline = (await f.restored())!.state.reviewWindow!.baseline;
      if (outcome === "success") {
        assert.equal(baseline?.kind, "checkpoint");
        await f.writeScript("SNAPSHOT_AFTER_CLEAR\n");
        await f.end();
        assert.match(f.rt.sent.at(-1)!.message, /Review evidence method: Tools \+ workspace changes/);
        assert.equal(fallbackWarnings().length, 1);
      } else {
        assert.ok(baseline?.kind === "tool" && baseline.fallback);
        assert.equal(fallbackWarnings().length, 2, "a re-failure warns once more");
        await f.end();
        // #1210: a re-failed capture on a chat-only turn warns but is not work.
        assert.equal(await readFile(f.calls, "utf8"), "1");
        assert.equal(fallbackWarnings().length, 2, "settlement repeats no warning");
        for (const text of ["question three", "question four"]) { await f.start(text); await f.end(); }
        assert.equal(attempts.mock.callCount(), 2, "back to Tools only for the session; no retry loop");
        assert.equal(fallbackWarnings().length, 2);
        await f.start("edit after re-failure");
        await f.writeScript("TOOLS_ONLY_AFTER_REFAIL\n");
        await f.end();
        assert.match(f.rt.sent.at(-1)!.message, /Tools only \(snapshot-failure fallback\)/);
        assert.equal(await readFile(f.calls, "utf8"), "2");
      }
      assert.equal(await readFile(f.configPath, "utf8"), diskBefore, "saved defaults are unchanged");
      assert.deepEqual(f.modelInputs, []);
    } finally { await f.dispose(); }
  });
}


// #465: a settings change that makes a pinned scheduled worker unrunnable
// disables that entry (canonical `enabled` flag) BEFORE scheduler replan, with
// a user-only warning. Save persists it, root Escape applies it for the
// session only, and Cancel changes nothing. The real scheduler runtime then
// never samples the entry as due.
for (const apply of ["save", "escape", "cancel"] as const) {
  test(`removing a pinned scheduled worker in /review-settings (${apply}) ${apply === "cancel" ? "changes nothing" : "disables the entry before replan, user-only"}`, async () => {
    let now = Date.UTC(2026, 0, 1, 12, 0, 10);
    resetSchedulerRuntimeForTests();
    getSchedulerRuntime().setEnabled(true);
    const f = await fixture({}, true, indexTestConfig.maxCorrectionCycles as number, async (stage, owned) => {
      if (stage !== "beforeActivation") return;
      const configPath = join(owned.root, "config.json");
      const configured = JSON.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, JSON.stringify({ ...configured,
        externalAgents: { ...configured.externalAgents, worker: { adapter: "run-as-binary", command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "process.exit(0)"] } } },
        execution: { maxWorkers: 1, workerResources: { pinned: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } } },
        scheduledTasks: { nightly: { name: "Nightly", cron: "* * * * *", enabled: true, kind: "execute",
          instructions: "scheduled work", workspace: join(owned.root, "workspace"), workerResourceId: "pinned" } },
      }));
    }, { schedulerTimer: { now: () => now, tickIntervalMs: 5 } });
    try {
      const dues: string[] = [];
      mock.method(ScheduledTaskRuntime.prototype as unknown as { dispatchDue: (id: string) => void }, "dispatchDue", (id: string) => { dues.push(id); });
      const replan = ScheduledTaskRuntime.prototype.replan;
      const enabledAtReplan: unknown[] = [];
      mock.method(ScheduledTaskRuntime.prototype, "replan", function(this: ScheduledTaskRuntime) {
        enabledAtReplan.push((this as unknown as { options: { catalog: () => Record<string, { enabled: boolean }> | undefined } }).options.catalog()?.nightly?.enabled);
        return replan.call(this);
      });
      const diskBefore = JSON.parse(await readFile(f.configPath, "utf8"));
      const root = apply === "save" ? "Save changes" : apply === "escape" ? undefined : "Cancel";
      await f.settings(["Worker resources", "1. worker", "Remove", "Back", root]);
      const disk = JSON.parse(await readFile(f.configPath, "utf8"));
      const disabledWarnings = f.warnings.filter((warning) => warning.includes('Scheduled task "Nightly" was disabled'));
      if (apply === "cancel") {
        assert.deepEqual(disk, diskBefore);
        assert.deepEqual(enabledAtReplan, [], "Cancel applies nothing");
        assert.equal(disabledWarnings.length, 0);
      } else {
        assert.deepEqual(enabledAtReplan, [false], "the entry is disabled before the scheduler replans");
        assert.equal(disabledWarnings.length, 1);
        assert.match(disabledWarnings[0]!, /worker resource pinned no longer exists/);
        if (apply === "save") {
          assert.equal(disk.scheduledTasks.nightly.enabled, false, "Save persists the disable");
          assert.equal(disk.scheduledTasks.nightly.workerResourceId, "pinned", "no other resource is chosen");
          assert.equal(disk.execution.workerResources.pinned, undefined);
        } else assert.deepEqual(disk, diskBefore, "root Escape applies for the session only");
      }
      // Cross the next due minute on the real runtime.
      now += 60_000;
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(dues, apply === "cancel" ? ["nightly"] : [], apply === "cancel" ? "positive control: the intact entry is still due" : "a disabled entry is never admitted");
      assert.deepEqual(f.modelInputs, []);
      assert.equal(f.rt.sent.length, 0, "no model turn or follow-up");
    } finally {
      getSchedulerRuntime().setEnabled(false);
      resetSchedulerRuntimeForTests();
      await f.dispose();
    }
  });
}

test("execution controller notices are bound to the native warning UI target, never model input", async () => {
  const f = await fixture();
  try {
    // A command context without UI falls back to the controller notify.
    await f.commands.get("subtasks")!("", {});
    assert.match(f.warnings.at(-1) ?? "", /^review gate subtasks/);
    // After a settings apply the target is that settings UI context.
    await f.settings(["Retention", undefined, undefined]);
    const before = f.warnings.length;
    await f.commands.get("subtasks")!("", {});
    assert.equal(f.warnings.length, before + 1);
    assert.deepEqual(f.modelInputs, []);
    assert.equal(f.rt.sent.length, 0);
  } finally { await f.dispose(); }
});


// #465 (review): the automatic disable belongs to each apply attempt, never the
// editable draft. A failed Save must not consume the disable or its warning.
for (const retry of ["keep-removed", "restore-before-retry"] as const) {
  test(`a failed Save then successful retry ${retry === "keep-removed" ? "disables the entry with one warning" : "keeps a restored entry enabled"}`, async () => {
    let missingWorkspace = "";
    const f = await fixture({}, true, indexTestConfig.maxCorrectionCycles as number, async (stage, owned) => {
      if (stage !== "beforeActivation") return;
      const configPath = join(owned.root, "config.json");
      const configured = JSON.parse(await readFile(configPath, "utf8"));
      missingWorkspace = join(owned.root, "created-later");
      await writeFile(configPath, JSON.stringify({ ...configured,
        externalAgents: { ...configured.externalAgents, worker: { adapter: "run-as-binary", command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "process.exit(0)"] } } },
        execution: { maxWorkers: 1, workerResources: { "external-worker": { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } } },
        scheduledTasks: {
          nightly: { name: "Nightly", cron: "0 3 * * *", enabled: true, kind: "execute", instructions: "scheduled work",
            workspace: join(owned.root, "workspace"), workerResourceId: "external-worker" },
          other: { name: "Other", cron: "0 4 * * *", enabled: true, kind: "execute", instructions: "unrelated", workspace: missingWorkspace },
        },
      }));
    });
    try {
      const fixAndSave = async () => { await mkdir(missingWorkspace); return "Save changes"; };
      await f.settings([
        "Worker resources", "1. worker", "Remove", "Back",
        "Save changes", // fails on the unrelated missing workspace
        ...(retry === "restore-before-retry" ? ["Worker resources", "Add worker resource", "worker [run-as-binary]", "1", "Back"] : []),
        fixAndSave,
      ]);
      assert.match(f.rt.notices.join("\n"), /workspace is not an existing directory/);
      const disk = JSON.parse(await readFile(f.configPath, "utf8"));
      const disabledWarnings = f.warnings.filter((warning) => warning.includes('Scheduled task "Nightly" was disabled'));
      assert.equal(disk.scheduledTasks.nightly.workerResourceId, "external-worker");
      assert.equal(disk.scheduledTasks.other.enabled, true);
      if (retry === "keep-removed") {
        assert.equal(disk.scheduledTasks.nightly.enabled, false);
        assert.equal(disk.execution.workerResources["external-worker"], undefined);
        assert.equal(disabledWarnings.length, 1, "the successful apply warns exactly once");
      } else {
        assert.equal(disk.scheduledTasks.nightly.enabled, true, "a restored worker keeps the entry enabled");
        assert.ok(disk.execution.workerResources["external-worker"]);
        assert.equal(disabledWarnings.length, 0);
      }
      assert.deepEqual(f.modelInputs, []);
    } finally { await f.dispose(); }
  });
}

// #1200: the configured capture deadline reaches every Pi Primary capture, and
// an expired one is a disclosed capture failure under the saved fallback.
const CAPTURE_TIMEOUT = {
  status: "failed" as const, reason: "raw_checkpoint_failed" as const,
  detail: "Review checkpoint capture timed out after 1234 ms.", evidenceCaptureFailure: true as const,
};
const withCaptureTimeout: FixtureSetupProbe = async (stage, { root }) => {
  if (stage !== "beforeActivation") return;
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), reviewCaptureTimeoutMs: 1234 }));
};
for (const fallback of [true, false]) {
  test(`Pi prompt capture timeout with fallback ${fallback ? "On latches Tools only until /review-clear" : "Off stays unreviewed and retries next prompt"}`, async () => {
    const f = await fixture({ snapshotFailureFallback: fallback }, true, undefined, withCaptureTimeout);
    try {
      let fail = true;
      const budgets: unknown[] = [];
      const capture = checkpoints.captureReviewCheckpoint;
      mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof capture>) => {
        budgets.push(args[2]?.reviewCaptureTimeoutMs);
        return fail ? CAPTURE_TIMEOUT : capture(...args);
      });
      const timeoutWarnings = () => f.warnings.filter((warning) => /Cause: baseline capture failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/.test(warning));
      await f.start();
      assert.equal(timeoutWarnings().length, 1);
      assert.match(timeoutWarnings()[0]!, fallback ? /^WARNING: Review evidence method: Tools only/ : /^WARNING: Review disabled for this turn/);
      await f.writeScript("AFTER_TIMEOUT\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8").catch(() => ""), fallback ? "1" : "");
      if (fallback) {
        assert.match(await readFile(f.prompt, "utf8"), /checkpoint_capture: capture_timeout/);
        await f.start("latched prompt");
        await f.end();
        assert.deepEqual(budgets, [1234], "the session latch never retries the capture");
        await f.commands.get("review-clear")!("", f.rt.ctx);
      }
      fail = false;
      await f.start("retry");
      assert.deepEqual(budgets, [1234, 1234]);
      assert.equal((await f.restored())!.state.reviewWindow!.baseline?.kind, "checkpoint");
      assert.equal(timeoutWarnings().length, 1);
      assert.deepEqual(f.modelInputs, []);
    } finally { await f.dispose(); }
  });

  test(`Pi settings-change and /review-continue captures carry the deadline (fallback ${fallback ? "On" : "Off"})`, async () => {
    const f = await fixture({ primaryToolOnly: true, snapshotFailureFallback: fallback }, true, 1, withCaptureTimeout);
    try {
      const budgets: unknown[] = [];
      mock.method(checkpoints, "captureReviewCheckpoint", async (...args: Parameters<typeof checkpoints.captureReviewCheckpoint>) => {
        budgets.push(args[2]?.reviewCaptureTimeoutMs);
        return CAPTURE_TIMEOUT;
      });
      mock.method(GenericCliAdapter.prototype, "run", async (request: ModelAdapterRequest): Promise<ReviewResult> =>
        ({ reviewerId: request.id, verdict: "needs_changes", summary: "CAP_REQUIRED_CORRECTION", findings: [] }));
      await f.start();
      await f.writeScript("ONE\n");
      await f.end();
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.writeScript("TWO\n");
      await f.end();
      assert.ok((await f.restored())!.state.reviewWindow!.lastCappedFollowUp);
      assert.deepEqual(budgets, []);
      await f.settings(["Reviewers", "Evidence methods", "Primary /", "Back", "Back", undefined]);
      assert.deepEqual(budgets, [1234]);
      assert.match(f.warnings.at(-1)!, /snapshot baseline capture failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/);
      if (!fallback) {
        // On is latched by the settings failure, so only Off captures again here.
        await f.commands.get("review-continue")!("", f.rt.ctx);
        assert.deepEqual(budgets, [1234, 1234]);
        assert.match(f.warnings.at(-1)!, /^WARNING: Primary \/review-continue: .*response checkpoint capture failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/);
        assert.equal((await f.restored())!.state.reviewWindow!.reviewHistory.at(-1)!.verdict, "needs_changes");
      }
    } finally { await f.dispose(); }
  });
}

type ToolActivity = { toolName: string; input: Record<string, unknown> };
/** #1210: tool activity that is not, on its own, a recognized mutation. */
const NON_MUTATING_ACTIVITY: Record<"bash" | "read" | "unknown", ToolActivity> = {
  bash: { toolName: "bash", input: { command: "fixture-update status" } },
  read: { toolName: "read", input: { path: "SCRIPT" } },
  unknown: { toolName: "FixtureUnknownTool", input: { topic: "status" } },
};
/** One settled call through the real Primary evidence hooks. `effect` stands for
 * whatever reached the workspace while the call was running. */
async function settledCall(f: Awaited<ReturnType<typeof fixture>>, toolCallId: string, call: ToolActivity, effect?: () => Promise<void>): Promise<void> {
  await trigger(f.rt.hooks, "tool_call", { toolCallId, ...call }, f.rt.ctx);
  await effect?.();
  await trigger(f.rt.hooks, "tool_result", { toolCallId, ...call, result: { content: [{ type: "text", text: "ok" }] } }, f.rt.ctx);
}
async function assertUnreviewed(f: Awaited<ReturnType<typeof fixture>>, message: string): Promise<void> {
  await assert.rejects(readFile(f.calls, "utf8"), /ENOENT/, message);
  assert.equal(f.rt.sent.length, 0, `${message}: no review transmission`);
  assert.deepEqual(f.modelInputs, [], `${message}: no model input`);
  assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: (passed|reviewer failed)/, `${message}: no invented outcome`);
}

// #1210: a failed initial snapshot is a reason to warn, never a reason to review.
// Each case needs its own session: the failure belongs to that first window.
for (const activity of ["chat-only", "bash", "read", "unknown"] as const) {
  test(`#1210 initial snapshot failure with fallback On: ${activity} turn warns but starts no review; a later edit is reviewed`, async () => {
    const f = await fixture({ snapshotFailureFallback: true });
    try {
      mock.method(checkpoints, "captureReviewCheckpoint", async () => ({
        status: "failed" as const, reason: "untracked_too_large" as const, detail: "injected eligible failure", evidenceCaptureFailure: true as const,
      }));
      await f.start("explain the build");
      if (activity !== "chat-only") await settledCall(f, "initial-activity", NON_MUTATING_ACTIVITY[activity]);
      await f.end();
      assert.equal(f.warnings.length, 1, "the capture failure is still disclosed exactly once");
      assert.match(f.warnings[0]!, /^WARNING: Review evidence method: Tools only \(snapshot-failure fallback\)/);
      assert.match(f.warnings[0]!, /Cause: baseline capture failed \(untracked_too_large\)/);
      await assertUnreviewed(f, `${activity} turn`);
      await f.start("change SCRIPT");
      await f.writeScript("EDIT_AFTER_QUIET_TURN\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      assert.match(f.rt.sent[0]!.message, /Tools only \(snapshot-failure fallback\)/);
      assert.equal(f.warnings.length, 1);
    } finally { await f.dispose(); }
  });
}

for (const activity of ["bash", "read", "unknown"] as const) {
  test(`#1210 Tools + workspace changes: ${activity} activity qualifies only with a new workspace delta`, async () => {
    const f = await fixture();
    try {
      await f.start("look around");
      await settledCall(f, "without-delta", NON_MUTATING_ACTIVITY[activity]);
      await f.end();
      await assertUnreviewed(f, `${activity} without a delta`);
      await f.start("look around again");
      await settledCall(f, "with-delta", NON_MUTATING_ACTIVITY[activity], () => writeFile(join(f.cwd, "SCRIPT"), "NEW_DELTA\n"));
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1", "a new delta in a tool-active turn is reviewed");
      const message = f.rt.sent[0]!.message;
      assert.match(message, /Review evidence method: Tools \+ workspace changes/);
      assert.match(await readFile(join(extractBundleDir(message, 1), "reviews/0001/patch.diff"), "utf8"), /-BEFORE_SCRIPT\n\+NEW_DELTA/);
      assert.deepEqual(f.warnings, []);
    } finally { await f.dispose(); }
  });
}

/** #1210: the reviewer is told that a call's result was never observed. Matches
 * the fact, not one phrasing; the generic Tools only notice does not satisfy it. */
const UNOBSERVED_RESULT_DISCLOSURE = /\b(?:no|without(?: an?)?|missing)(?: (?:matching|corresponding|recorded|captured|observed|tool|call))* results?\b|\bresults?\b[^.\n]{0,60}\b(?:not|never) (?:observed|captured|recorded|received|available)|\boutcomes?\b[^.\n]{0,60}\b(?:unknown|indeterminate|unconfirmed|unverified|not (?:observed|captured|recorded|established|confirmed|known))/i;
/** Only the material for this review: the fixed reviewer policy text precedes it. */
async function reviewMaterial(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const prompt = await readFile(f.prompt, "utf8");
  const start = prompt.indexOf("User request context:");
  assert.ok(start >= 0, "the reviewer prompt carries its request context");
  return prompt.slice(start);
}
const MUTATION_ATTEMPTS: Record<"write" | "redirect", ToolActivity> = {
  write: { toolName: "write", input: { path: "SCRIPT", content: "ATTEMPTED_CONTENT\n" } },
  redirect: { toolName: "bash", input: { command: "fixture-update > SCRIPT" } },
};
for (const mode of ["configured", "fallback"] as const) for (const attempt of ["write", "redirect"] as const) {
  const arm = async (): Promise<Awaited<ReturnType<typeof fixture>>> => {
    const f = await fixture(mode === "configured" ? { primaryToolOnly: true } : { snapshotFailureFallback: true });
    if (mode === "fallback") mock.method(checkpoints, "captureReviewCheckpoint", async () => ({
      status: "failed" as const, reason: "untracked_too_large" as const, evidenceCaptureFailure: true as const,
    }));
    return f;
  };
  test(`#1210 ${mode} Tools only: a ${attempt} attempt with no matching result is reviewed without claiming it succeeded`, async () => {
    const f = await arm();
    try {
      await f.start();
      await trigger(f.rt.hooks, "tool_call", { toolCallId: "unpaired-attempt", ...MUTATION_ATTEMPTS[attempt] }, f.rt.ctx);
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1", "the recognized attempt qualifies");
      const message = f.rt.sent[0]!.message;
      assert.match(message, mode === "configured" ? /Review evidence method: Tools only\./ : /Review evidence method: Tools only \(snapshot-failure fallback\)\./);
      assert.match(message, /missing observations are not proof of no effects/);
      const review = join(extractBundleDir(message, 1), "reviews/0001");
      assert.equal(JSON.parse(await readFile(join(review, "metadata.json"), "utf8")).exactSnapshotReviewed, false);
      const events = (await f.restored())!.state.reviewWindow!.exchanges.flatMap((exchange) => exchange.evidenceEvents);
      assert.deepEqual(events.map((event) => event.phase), ["tool_call"], "no result is invented for the attempt");
      const material = await reviewMaterial(f);
      assert.match(material, /SCRIPT/, "the attempted target is shown");
      assert.doesNotMatch(material, /tool_result|outcome success|\bsucceeded\b|completed successfully/i);
      for (const patch of ["patch.diff", "side-effect.patch.diff"]) {
        assert.doesNotMatch(await readFile(join(review, patch), "utf8"), /ATTEMPTED_CONTENT/, "an attempt is not presented as a change");
      }
      assert.equal(await readFile(join(f.cwd, "SCRIPT"), "utf8"), "BEFORE_SCRIPT\n");
    } finally { await f.dispose(); }
  });
  test(`#1210 ${mode} Tools only: the reviewer is told a ${attempt} attempt has no observed result, and a completed write carries no such limit`, async () => {
    const f = await arm();
    try {
      await f.start();
      await trigger(f.rt.hooks, "tool_call", { toolCallId: "unpaired-attempt", ...MUTATION_ATTEMPTS[attempt] }, f.rt.ctx);
      await f.end();
      assert.match(await reviewMaterial(f), UNOBSERVED_RESULT_DISCLOSURE);
    } finally { await f.dispose(); }
    const completed = await arm();
    try {
      await completed.start();
      await completed.writeScript("COMPLETED_WRITE\n");
      await completed.end();
      assert.equal(await readFile(completed.calls, "utf8"), "1");
      assert.doesNotMatch(await reviewMaterial(completed), UNOBSERVED_RESULT_DISCLOSURE);
    } finally { await completed.dispose(); }
  });
}

/** The only selected reviewer cannot be resolved; `fake` stays configured so a
 * test can select it in-session. */
const withMissingReviewer: FixtureSetupProbe = async (stage, { root }) => {
  if (stage !== "beforeActivation") return;
  const path = join(root, "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.review.primaryReviewers = [{ source: "external", id: "gone" }];
  await writeFile(path, JSON.stringify(config));
};
const missingReviewerNotices = (f: Awaited<ReturnType<typeof fixture>>): string[] =>
  f.rt.notices.filter((notice) => /no configured reviewer is currently available/.test(notice));

for (const primaryToolOnly of [false, true]) {
  test(`#1210 missing reviewer under ${primaryToolOnly ? "Tools only" : "Tools + workspace changes"}: quiet turns stay silent; eligible work gets one notice and stays pending until a reviewer can run`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withMissingReviewer);
    try {
      for (const activity of ["chat-only", "bash", "read", "unknown"] as const) {
        await f.start(`quiet ${activity}`);
        if (activity !== "chat-only") await settledCall(f, `quiet-${activity}`, NON_MUTATING_ACTIVITY[activity]);
        await f.end();
        assert.deepEqual(missingReviewerNotices(f), [], `${activity}: the turn would not be reviewed, so no reviewer is missing`);
        await assertUnreviewed(f, `quiet ${activity} turn`);
      }
      await f.start("ELIGIBLE_REQUEST");
      await f.writeScript("PENDING_WORK\n");
      await f.end();
      assert.equal(missingReviewerNotices(f).length, 1, "eligible work reports the missing reviewer once");
      assert.match(missingReviewerNotices(f)[0]!, /\/review-settings/);
      await assertUnreviewed(f, "no reviewer can run");
      const pending = (await f.restored())!.state.reviewWindow!;
      assert.equal(pending.baseline?.kind, primaryToolOnly ? "tool" : "checkpoint");
      assert.equal(pending.reviewHistory.length, 0, "no verdict is recorded");
      assert.ok(pending.evidence.events.some((event) => event.toolName === "write" && event.phase === "tool_call"), "the work's evidence is kept");
      // Selecting a usable reviewer lets the next eligible turn review both.
      await f.settings(["Reviewers", "Primary reviewers", "gone", "fake", "Back", "Back", "Save changes"]);
      await f.start("FOLLOW_UP_REQUEST");
      await f.writeScript("FOLLOW_UP_WORK\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      assert.equal(missingReviewerNotices(f).length, 1);
      const review = join(extractBundleDir(f.rt.sent[0]!.message, 1), "reviews/0001");
      const request = await readFile(join(review, "request.md"), "utf8");
      assert.match(request, /ELIGIBLE_REQUEST/);
      assert.match(request, /FOLLOW_UP_REQUEST/);
      assert.match(await readFile(join(review, primaryToolOnly ? "side-effect.patch.diff" : "patch.diff"), "utf8"), /-BEFORE_SCRIPT\n\+FOLLOW_UP_WORK/,
        "the review compares against the pending work's original basis");
    } finally { await f.dispose(); }
  });
}

test("#1210 missing reviewer after an initial snapshot failure: a chat-only turn shows only the snapshot warning", async () => {
  const f = await fixture({ snapshotFailureFallback: true }, true, undefined, withMissingReviewer);
  try {
    mock.method(checkpoints, "captureReviewCheckpoint", async () => ({
      status: "failed" as const, reason: "untracked_too_large" as const, evidenceCaptureFailure: true as const,
    }));
    await f.start("explain the build");
    await f.end();
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0]!, /Tools only \(snapshot-failure fallback\)/);
    assert.deepEqual(missingReviewerNotices(f), []);
    await assertUnreviewed(f, "chat-only turn");
    await f.start();
    await f.writeScript("PENDING_FALLBACK_WORK\n");
    await f.end();
    assert.equal(missingReviewerNotices(f).length, 1);
    const pending = (await f.restored())!.state.reviewWindow!;
    assert.ok(pending.baseline?.kind === "tool" && pending.baseline.fallback);
    assert.ok(pending.evidence.events.some((event) => event.toolName === "write"));
  } finally { await f.dispose(); }
});

/** The selected reviewer follows `reviewer-mode` in the fixture root: "hang"
 * waits for cancellation, anything else passes.
 * `calls` counts attempts and `prompt` holds only the latest one. */
const withControlledReviewer: FixtureSetupProbe = async (stage, { root }) => {
  if (stage !== "beforeActivation") return;
  const path = join(root, "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.externalAgents.fake.review.args = ["-e", [
    "const fs=require('node:fs');const read=(p,d)=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):d;",
    `const mode=read(${JSON.stringify(join(root, "reviewer-mode"))},'pass'),calls=${JSON.stringify(join(root, "calls"))};`,
    "let prompt='';process.stdin.on('data',(chunk)=>{prompt+=chunk;});process.stdin.on('end',()=>{",
    `fs.writeFileSync(${JSON.stringify(join(root, "prompt"))},prompt);fs.writeFileSync(calls,String(Number(read(calls,'0'))+1));`,
    `if(mode==='hang'){fs.writeFileSync(${JSON.stringify(join(root, "hanging"))},'ready');setInterval(()=>{},1000);return;}`,
    "process.stdout.write(JSON.stringify({verdict:'pass',summary:'reviewed',findings:[]}));});",
  ].join("")];
  await writeFile(path, JSON.stringify(config));
};
const reviewerMode = (f: Awaited<ReturnType<typeof fixture>>, mode: "hang" | "pass"): Promise<void> =>
  writeFile(join(f.root, "reviewer-mode"), mode);
const evidenceModes = [["Tools + workspace changes", false], ["Tools only", true]] as const;
const INTERRUPTED_WRITE: ToolActivity = { toolName: "write", input: { path: "SCRIPT", content: "INTERRUPTED_CONTENT\n" } };
const NEXT_WRITE: ToolActivity = { toolName: "write", input: { path: "SCRIPT", content: "NEXT_CONTENT\n" } };
/** A write starts and its result never arrives. An aborted run still settles;
 * otherwise the next prompt is the first event after the call. */
async function interruptWrite(f: Awaited<ReturnType<typeof fixture>>, ending: "aborted run" | "no completion event"): Promise<void> {
  // Exercise admission, then interrupt before the result hook, not a policy block.
  const interrupted = new Error("interrupted after admission");
  await assert.rejects(invokeNativeToolCall(f.rt.hooks, {
    name: "write", execute: async () => { throw interrupted; },
  }, "interrupted-write", INTERRUPTED_WRITE.input, f.rt.ctx), error => error === interrupted);
  if (ending === "aborted run") {
    await triggerAgentEnd(f.rt.hooks, { cwd: f.cwd, messages: [], signal: AbortSignal.abort() }, f.rt.ctx);
  }
}
async function settledNextWrite(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const result = await invokeNativeToolCall(f.rt.hooks, { name: "write", execute: async () => {
    await writeFile(join(f.cwd, "SCRIPT"), "NEXT_CONTENT\n");
  } }, "next-write", NEXT_WRITE.input, f.rt.ctx);
  assert.notEqual(result.isError, true);
}

for (const [label, primaryToolOnly] of evidenceModes) {
  for (const [ending, next] of [["no completion event", "chat"], ["aborted run", "chat"], ["no completion event", "same-target write"]] as const) {
    test(`#1211 ${label}: a write interrupted (${ending}) stays pending through the next ${next} prompt with its own attribution`, async () => {
      const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
      try {
        await f.start("ORIGINAL_REQUEST");
        await interruptWrite(f, ending);
        await assertUnreviewed(f, "an interruption is not a review");
        await f.start("NEXT_REQUEST");
        if (next !== "chat") await settledNextWrite(f);
        await f.end();
        assert.equal(await readFile(f.calls, "utf8"), "1", "the interrupted write is still reviewable work");
        const window = (await f.restored())!.state.reviewWindow!;
        const owner = window.exchanges.find((exchange) => exchange.evidenceEvents.some((event) => /INTERRUPTED_CONTENT/.test(event.summary)));
        assert.ok(owner, "the interrupted call is retained");
        assert.equal(owner.userRequests[0]?.text, "ORIGINAL_REQUEST", "it stays with the request that made it");
        assert.equal(owner.evidenceEvents[0]!.exchangeSequence, 1, "it keeps its original exchange");
        const events = window.evidence.events;
        assert.deepEqual(events.map((event) => event.phase), next === "chat" ? ["tool_call"] : ["tool_call", "tool_call", "tool_result"],
          "no completion is invented");
        if (next !== "chat") {
          assert.match(events[2]!.summary, /next-write/, "the only result belongs to the next turn's own call");
          assert.doesNotMatch(events[2]!.summary, /interrupted-write|INTERRUPTED_CONTENT/);
        }
        const request = await readFile(join(extractBundleDir(f.rt.sent[0]!.message, 1), "reviews/0001/request.md"), "utf8");
        assert.match(request, /ORIGINAL_REQUEST/);
        assert.match(request, /NEXT_REQUEST/);
      } finally { await f.dispose(); }
    });
  }
  for (const next of ["chat", "same-target write"] as const) {
    test(`#1211 ${label}: after an interruption and a ${next} prompt, the reviewer is told the write's result is missing`, async () => {
      const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
      try {
        await f.start("ORIGINAL_REQUEST");
        await interruptWrite(f, "no completion event");
        await f.start("NEXT_REQUEST");
        if (next !== "chat") await settledNextWrite(f);
        await f.end();
        assert.equal(await readFile(f.calls, "utf8"), "1");
        const material = await reviewMaterial(f);
        assert.match(material, /INTERRUPTED_CONTENT/, "the attempt itself is shown");
        assert.match(material, UNOBSERVED_RESULT_DISCLOSURE, "the next turn's result does not stand in for the missing one");
      } finally { await f.dispose(); }
    });
  }
  for (const interrupted of [true, false]) test(`#1211 ${label}: an identical rewrite in ${interrupted ? "an interrupted" : "a settled"} pass response stays quiet`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("ORIGINAL_REQUEST");
      // Write another file first so duplicate-call protection does not
      // refuse the identical rewrite before its operation can run.
      const first = await invokeNativeToolCall(f.rt.hooks, {
        name: "write", execute: async () => writeFile(join(f.cwd, "OTHER"), "first\n"),
      }, "first", { path: "OTHER", content: "first\n" }, f.rt.ctx);
      assert.notEqual(first.isError, true);
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.writeScript("BEFORE_SCRIPT\n");
      if (!interrupted) await f.end();
      await f.start("NEXT_REQUEST");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
    } finally { await f.dispose(); }
  });
  test(`#1211 ${label}: interrupted user-requested generator work after a pass keeps its own activity`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("original");
      await f.writeScript("first\n");
      await f.end();
      await f.start("run the generator");
      await settledCall(f, "generator", NON_MUTATING_ACTIVITY.bash, () => writeFile(join(f.cwd, "SCRIPT"), "generated\n"));
      await triggerAgentEnd(f.rt.hooks, { cwd: f.cwd, messages: [], signal: AbortSignal.abort() }, f.rt.ctx);
      await f.start("chat");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), primaryToolOnly ? "1" : "2");
    } finally { await f.dispose(); }
  });
  test(`#1211 ${label}: an interrupted post-pass read does not assign drift to the next chat`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("original");
      await f.writeScript("first\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await settledCall(f, "read", NON_MUTATING_ACTIVITY.read);
      await triggerAgentEnd(f.rt.hooks, { cwd: f.cwd, messages: [], signal: AbortSignal.abort() }, f.rt.ctx);
      await writeFile(join(f.cwd, "SCRIPT"), "sibling\n");
      await f.start("chat");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
    } finally { await f.dispose(); }
  });
  test(`#1211 ${label}: cancelling a post-pass review leaves the new write pending`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("original");
      await f.writeScript("first\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await f.writeScript("second\n");
      await reviewerMode(f, "hang");
      const pending = f.end();
      await waitForFile(join(f.root, "hanging"));
      await f.commands.get("review-cancel")!("", f.rt.ctx);
      await pending;
      assert.equal(await readFile(f.calls, "utf8"), "2");
      await reviewerMode(f, "pass");
      await f.start("chat");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "3");
    } finally { await f.dispose(); }
  });
  test(`#1211 ${label}: a write interrupted while answering a pass is reviewed after the next prompt, not covered by that pass`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("ORIGINAL_REQUEST");
      await f.writeScript("REVIEWED_CONTENT\n");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "1");
      await trigger(f.rt.hooks, "before_agent_start", { cwd: f.cwd }, f.rt.ctx);
      await interruptWrite(f, "aborted run");
      assert.equal((await f.restored())!.state.reviewWindow!.reviewHistory.length, 1, "the interruption records no verdict");
      await f.start("NEXT_REQUEST");
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "2");
      assert.match(await reviewMaterial(f), /INTERRUPTED_CONTENT/);
    } finally { await f.dispose(); }
  });
}

// An unknown command qualifies only through its workspace delta, so it applies
// to snapshots; a recognized write also qualifies under Tools only.
const CANCELLED_REVIEW_CASES = [
  ["Tools + workspace changes", false, "an unknown command's delta", "chat"],
  ["Tools + workspace changes", false, "an unknown command's delta", "read"],
  ["Tools + workspace changes", false, "a write", "chat"],
  ["Tools only", true, "a write", "chat"],
] as const;
for (const [label, primaryToolOnly, work, retry] of CANCELLED_REVIEW_CASES) {
  test(`#1211 ${label}: a cancelled review of ${work} leaves it pending for the next ${retry} prompt`, async () => {
    const f = await fixture({ primaryToolOnly }, true, undefined, withControlledReviewer);
    try {
      await f.start("ORIGINAL_REQUEST");
      if (work === "a write") await f.writeScript("PENDING_WORK\n");
      else await settledCall(f, "pending-work", NON_MUTATING_ACTIVITY.bash,
        () => writeFile(join(f.cwd, "SCRIPT"), "PENDING_WORK\n"));
      await reviewerMode(f, "hang");
      const settled = f.end();
      await waitForFile(f.calls);
      await f.commands.get("review-cancel")!("", f.rt.ctx);
      await settled;
      assert.match(f.rt.notices.join("\n"), /review gate: review cancelled; reviewer processes stopped/);
      assert.deepEqual((await f.restored())!.state.reviewWindow!.reviewHistory, [], "a cancellation records no verdict");
      assert.equal(await readFile(f.calls, "utf8"), "1");
      assert.doesNotMatch(f.rt.notices.join("\n"), /review gate: passed/);
      await reviewerMode(f, "pass");
      await f.start("RETRY_REQUEST");
      if (retry === "read") await settledCall(f, "retry-read", NON_MUTATING_ACTIVITY.read);
      await f.end();
      assert.equal(await readFile(f.calls, "utf8"), "2", "work without a verdict is still owed a review");
      const window = (await f.restored())!.state.reviewWindow!;
      assert.equal(window.reviewHistory.at(-1)!.verdict, "pass");
      const review = join(extractBundleDir(f.rt.sent.at(-1)!.message, 2), "reviews/0002");
      assert.match(await readFile(join(review, primaryToolOnly ? "side-effect.patch.diff" : "patch.diff"), "utf8"), /-BEFORE_SCRIPT\n\+PENDING_WORK/);
      const request = await readFile(join(review, "request.md"), "utf8");
      assert.match(request, /ORIGINAL_REQUEST/);
      assert.match(request, /RETRY_REQUEST/);
    } finally { await f.dispose(); }
  });
}

test("#1211 Tools + workspace changes: drift from an idle turn is not attributed to the next turn's read", async () => {
  const f = await fixture();
  try {
    // Drift during a chat-only turn keeps the window and its original baseline.
    await f.start("chat");
    await writeFile(join(f.cwd, "SCRIPT"), "DRIFT_DURING_CHAT\n");
    await f.end();
    await f.start("look around");
    await settledCall(f, "read-after-drift", NON_MUTATING_ACTIVITY.read);
    await f.end();
    await assertUnreviewed(f, "a read after another writer's drift");
    await f.start("change SCRIPT");
    await f.writeScript("OWN_EDIT\n");
    await f.end();
    assert.equal(await readFile(f.calls, "utf8"), "1", "a genuine edit is still reviewed");
  } finally { await f.dispose(); }
});
