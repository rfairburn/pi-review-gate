import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { activate } from "../src/index";
import { normalizeConfig } from "../src/config";
import { ExecutionToolManager } from "../src/execution/tool";
import {
  EXECUTOR_TOOL_CATALOG_ENV,
  createExecutorToolCatalog,
  createPiWorkerToolCatalog,
  type ExecutorToolCatalog,
} from "../src/execution/tool-catalog";
import { GIT_READ_TOOL_NAME } from "../src/git-read/tool";
import { createState } from "../src/state";
import { InteractiveBrowserManager } from "../src/web/interactive-browser";

const executionToolNames = [
  "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue",
  "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels",
];
const backgroundShellToolNames = ["ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"];
const webToolNames = [
  "WebSearch", "WebFetch", "BrowserExtract",
  "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
  "BrowserScroll", "BrowserHover", "BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress",
  "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard",
  "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
];

let previousConfig: string | undefined;
let previousDisabled: string | undefined;
let previousRole: string | undefined;
let previousToolCatalog: string | undefined;

beforeEach(() => {
  previousConfig = process.env.PI_REVIEW_GATE_CONFIG;
  previousDisabled = process.env.PI_REVIEW_GATE_DISABLED;
  previousRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  previousToolCatalog = process.env[EXECUTOR_TOOL_CATALOG_ENV];
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.PI_REVIEW_GATE_CONFIG;
  else process.env.PI_REVIEW_GATE_CONFIG = previousConfig;
  if (previousDisabled === undefined) delete process.env.PI_REVIEW_GATE_DISABLED;
  else process.env.PI_REVIEW_GATE_DISABLED = previousDisabled;
  if (previousRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = previousRole;
  if (previousToolCatalog === undefined) delete process.env[EXECUTOR_TOOL_CATALOG_ENV];
  else process.env[EXECUTOR_TOOL_CATALOG_ENV] = previousToolCatalog;
});

interface ActivationCapture {
  hooks: Map<string, unknown[]>;
  tools: Set<string>;
  commands: string[];
  notices: string[];
}

function captureHost(): { pi: Record<string, unknown>; captured: ActivationCapture } {
  const captured: ActivationCapture = {
    hooks: new Map(),
    tools: new Set(),
    commands: [],
    notices: [],
  };
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) {
      captured.hooks.set(name, [...(captured.hooks.get(name) ?? []), handler]);
    },
    registerTool(tool: { name: string }) {
      captured.tools.add(tool.name);
    },
    registerCommand(name: string) {
      captured.commands.push(name);
    },
    notify(message: string) {
      captured.notices.push(message);
    },
  };
  return { pi, captured };
}

async function writeConfig(dir: string): Promise<string> {
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: true }), "utf8");
  return configPath;
}

test("worker browser approval is launch-scoped and never widens research authorization", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-worker-browser-policy-"));
  const originalUpdate = InteractiveBrowserManager.prototype.updateConfig;
  const updates: string[] = [];
  InteractiveBrowserManager.prototype.updateConfig = function (config, policy) {
    updates.push(policy ?? "ask");
    return originalUpdate.call(this, config, policy);
  };
  try {
    const configPath = join(dir, "config.json");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    delete process.env.PI_REVIEW_GATE_DISABLED;
    for (const mode of ["ask", "automatically-accept", "automatically-deny"]) {
      await writeFile(configPath, JSON.stringify({ enabled: true, web: { browserInteractionApproval: mode } }));
      const definitions = new Map<string, any>();
      const hooks = new Map<string, Array<(...args: any[]) => any>>();
      let active = ["read"];
      // Research catalog narrowing itself is covered by execution-tool tests;
      // this fixture checks the child's consumption cannot widen that boundary.
      const allowed = ["read", ...webToolNames.filter((name) => !["BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress", "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard"].includes(name))];
      process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify({ allowedToolCatalog: allowed, initialActiveTools: ["read"] });
      await activate({
        registerTool(tool: any) { definitions.set(tool.name, tool); active.push(tool.name); },
        on(name: string, hook: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
        getAllTools: () => [{ name: "read", description: "Read" }, ...definitions.values()],
        getActiveTools: () => [...active],
        setActiveTools(names: string[]) { active = [...names]; },
        notify() {},
      });
      assert.equal(updates.at(-1), mode, "worker activation loads the saved approval mode through WebToolManager");
      const updateCount = updates.length;
      await writeFile(configPath, JSON.stringify({ enabled: true, web: { browserInteractionApproval: "ask" } }));
      const ctx = { cwd: dir, ui: {}, sessionManager: {} };
      for (const hook of hooks.get("session_start") ?? []) await hook({ cwd: dir }, ctx);
      for (const hook of hooks.get("before_agent_start") ?? []) await hook({ cwd: dir }, ctx);
      assert.equal(updates.length, updateCount, "already-running worker does not reload changed policy");
      for (const name of ["BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress", "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard"]) {
        const result = await definitions.get("tool_search").execute("restricted", { query: name });
        assert.deepEqual(result.details.activated, []);
        assert.equal(active.includes(name), false, `${mode} cannot grant research ${name}`);
      }
      const observation = await definitions.get("tool_search").execute("observe", { query: "BrowserHover" });
      assert.deepEqual(observation.details.activated, ["BrowserHover"]);
    }
    assert.deepEqual(updates, ["ask", "automatically-accept", "automatically-deny"]);
  } finally {
    InteractiveBrowserManager.prototype.updateConfig = originalUpdate;
    await rm(dir, { recursive: true, force: true });
  }
});

test("executor role registers web tools and background shell without orchestration or review machinery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-executor-role-"));
  try {
    process.env.PI_REVIEW_GATE_CONFIG = await writeConfig(dir);
    delete process.env.PI_REVIEW_GATE_DISABLED;
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";

    const { pi, captured } = captureHost();
    await activate(pi);

    for (const tool of webToolNames) {
      assert.ok(captured.tools.has(tool), `expected executor child to register ${tool}`);
    }
    for (const tool of backgroundShellToolNames) {
      assert.ok(captured.tools.has(tool), `expected executor child to register ${tool}`);
    }
    // #73: GitRead registers in the executor runtime too; its visibility is
    // owned by the durable catalog boundary, not by registration.
    assert.ok(captured.tools.has(GIT_READ_TOOL_NAME), "expected executor child to register GitRead");
    for (const tool of executionToolNames) {
      assert.equal(captured.tools.has(tool), false, `executor child must not register ${tool}`);
    }
    // Executor children keep the native duplicate preflight hooks (message_end,
    // tool_call, tool_execution_start, tool_result, session resets) and the
    // deferred-manager turn/MCP reconciliation hooks, plus background-shell
    // and #84 diagnostic lifecycle hooks. message_start is the background
    // shell's observed-injection listener (#281: exit wakes are tracked until
    // their custom message enters the transcript). Background shell no longer
    // registers agent_start just to hold routine wakes until settlement. Orchestrator
    // review machinery (before_agent_start and the orchestrator's input
    // handler) and its command surface must stay out of executor children.
    // The tool-protection coordinator contributes `input` only to label
    // live-ingress evidence sources and `tool_execution_end` to retire its
    // bounded annotation state; neither is the orchestrator review path.
    assert.deepEqual([...captured.hooks.keys()].sort(), [
      "agent_end",
      "agent_settled",
      "context",
      "input",
      "mcp_servers_change",
      "message_end",
      "message_start",
      "session_shutdown",
      "session_start",
      "session_tree",
      "tool_call",
      "tool_execution_end",
      "tool_execution_start",
      "tool_result",
      "turn_start",
    ]);
    // agent_end is the only name the #84 bridge shares with the orchestrator's
    // review machinery; pin its count so provenance stays exact (web tools and
    // the background shell register no agent_end).
    assert.equal((captured.hooks.get("agent_end") as unknown[] | undefined)?.length, 1,
      "executor agent_end must be the #84 reporting bridge only");
    assert.deepEqual(captured.commands, [], "executor child must not register review commands");
    assert.ok(!captured.notices.some((notice) => notice.includes("disabled")), "executor child must not report the gate disabled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executor role defers to the durable initial subset and activates authorized matches on the next turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-executor-deferred-"));
  try {
    process.env.PI_REVIEW_GATE_CONFIG = await writeConfig(dir);
    delete process.env.PI_REVIEW_GATE_DISABLED;
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    const parentStyleCatalog = await catalogProducedByExecutionToolManager();
    assert.ok(parentStyleCatalog.allowedToolCatalog.includes("SubtasksStart"));
    process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(createPiWorkerToolCatalog(parentStyleCatalog));

    type Tool = {
      name: string;
      description?: string;
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    };
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    // Registration-order probe: the full executor path must register the #84
    // diagnostic bridge last, after the settlement retirement hooks.
    const registrationSequence = new Map<(...args: unknown[]) => unknown, number>();
    let registrationCounter = 0;
    const definitions = new Map<string, Tool>([
      ["read", { name: "read", description: "Read files." }],
      ["edit", { name: "edit", description: "Edit files." }],
    ]);
    let active = ["read", "edit"];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        registrationSequence.set(handler, registrationCounter);
        registrationCounter += 1;
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerTool(tool: Tool) {
        definitions.set(tool.name, tool);
        active.push(tool.name);
      },
      getActiveTools: () => [...active],
      getAllTools: () => [...definitions.values()],
      setActiveTools(names: string[]) { active = [...names]; },
      notify() {},
    };

    await activate(pi);

    // Full-executor-path ordering: web tools, the background shell, and the
    // settlement retirement register their session_shutdown hooks before the
    // #84 diagnostic bridge registers its reset, so the bridge's synchronous
    // shutdown can never be dispatched ahead of them. The bridge is also the
    // last thing the full executor branch registers.
    {
      const sequence = (handler: (...args: unknown[]) => unknown): number => {
        const value = registrationSequence.get(handler);
        assert.ok(value !== undefined, "handler must have been registered through pi.on");
        return value;
      };
      const shutdownHandlers = hooks.get("session_shutdown")!;
      assert.equal(shutdownHandlers.length, 5, "web tools + background shell reaper + settlement retirement + diagnostic reset + tool-protection reset");
      // The bridge registers its session_tree immediately before its shutdown
      // reset. The tool-protection coordinator has a later pair of the same
      // shape, so anchor on the earliest matching pair (the bridge) rather than
      // the last session_tree handler.
      const sessionTree = (hooks.get("session_tree") ?? []).find((handler) =>
        shutdownHandlers.some((candidate) => sequence(candidate) === sequence(handler) + 1));
      assert.ok(sessionTree, "the #84 bridge must register session_tree");
      const bridgeShutdown = shutdownHandlers.find((handler) => sequence(handler) === sequence(sessionTree!) + 1);
      assert.ok(bridgeShutdown, "the bridge's session_shutdown must directly follow its session_tree registration");
      const protectionReset = shutdownHandlers.at(-1);
      assert.ok(protectionReset && protectionReset !== bridgeShutdown, "the tool-protection reset is the last shutdown handler");
      assert.ok(shutdownHandlers.every((handler) =>
        handler === bridgeShutdown || handler === protectionReset || sequence(handler) < sequence(bridgeShutdown!),
      ), "diagnostic bridge must be registered after web, shell, and settlement shutdown handlers");
      const latestSequence = Math.max(...[...hooks.values()].flat().map(sequence));
      assert.equal(sequence(protectionReset!), latestSequence, "the tool-protection reset is the last thing the full executor branch registers");
      assert.ok(sequence(bridgeShutdown!) < sequence(protectionReset!), "the diagnostic reset still precedes the tool-protection reset");
    }

    const ctx = { cwd: dir, ui: {}, sessionManager: {} };
    for (const hook of hooks.get("session_start") ?? []) await hook({ cwd: dir }, ctx);
    assert.equal(process.env[EXECUTOR_TOOL_CATALOG_ENV], undefined, "bootstrap catalog is removed before worker tools run");
    assert.deepEqual(active, ["read", "edit", "tool_search"]);

    const before = await Promise.all((hooks.get("before_agent_start") ?? []).map((hook) =>
      hook({ cwd: dir, systemPrompt: "native Pi prompt" }, ctx)
    ));
    const guidance = before.map((value) =>
      (value as { systemPrompt?: string } | undefined)?.systemPrompt ?? ""
    ).join("\n");
    assert.match(guidance, /native Pi prompt/);
    for (const name of [...webToolNames, "ShellList"]) {
      assert.match(guidance, new RegExp(`"${name}"`));
    }
    for (const name of ["read", "edit", "tool_search"]) {
      assert.doesNotMatch(guidance, new RegExp(`"${name}"`), "baseline-loaded tools must not be redundantly listed");
    }
    assert.doesNotMatch(guidance, /SubtasksStart|SubtasksInspect/);
    assert.match(guidance, /exact name/i);
    assert.match(guidance, /next turn/i);
    assert.match(guidance, /"WebSearch" \(Search the public web\)/);
    assert.doesNotMatch(guidance, /Read files|Edit files|parameters|properties/);

    // #388: a Pi 1.2 idle custom-message run keeps the worker's boundary
    // reassertion but gains no inventory injection it never had before.
    const customStart = await Promise.all((hooks.get("before_agent_start") ?? []).map((hook) =>
      hook({ cwd: dir, messageType: "custom", message: { role: "custom", customType: "pi-review-background-ready", content: "resume" }, systemPrompt: "native Pi prompt" }, ctx)
    ));
    assert.ok(customStart.every((value) => value === undefined), `no worker prompt injection on a custom run: ${JSON.stringify(customStart)}`);
    assert.deepEqual(active, ["read", "edit", "tool_search"], "the custom run reasserted the captured worker set");

    const search = definitions.get("tool_search");
    assert.ok(search?.execute);
    const loaded = await search.execute("load-web", { query: "WebSearch" });
    assert.deepEqual((loaded.details as { activated: string[] }).activated, ["WebSearch"]);
    assert.deepEqual(active, ["read", "edit", "tool_search", "WebSearch"]);

    for (const hook of hooks.get("tool_result") ?? []) await hook({ toolName: "tool_search" }, ctx);
    const after = await Promise.all((hooks.get("before_agent_start") ?? []).map((hook) =>
      hook({ cwd: dir, systemPrompt: "native Pi prompt" }, ctx)
    ));
    const guidanceAfterActivation = after.map((value) =>
      (value as { systemPrompt?: string } | undefined)?.systemPrompt ?? ""
    ).join("\n");
    assert.equal(guidanceAfterActivation, guidance, "activation must not churn the stable discovery summary");
    assert.deepEqual(active, ["read", "edit", "tool_search", "WebSearch"], "activation remains additive on the next model turn");

    const unmatched = await search.execute("load-unmatched", { query: "nonexistent-capability-token" });
    assert.deepEqual((unmatched.details as { activated: string[] }).activated, []);
    assert.equal(active.includes("ShellLog"), false);

    const screenshot = await search.execute("load-screenshot", { query: "BrowserScreenshot" });
    assert.deepEqual((screenshot.details as { activated: string[] }).activated, ["BrowserScreenshot"]);
    assert.ok(active.includes("BrowserScreenshot"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function catalogProducedByExecutionToolManager(): Promise<ExecutorToolCatalog> {
  const tools: Array<{ name: string; execute?: (...args: any[]) => Promise<Record<string, any>> }> = [];
  const activeNames = ["read", "edit", ...webToolNames, "ShellList", ...executionToolNames];
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      "fake": {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: {
          protocol: "pi-review-executor-jsonl-v1",
          args: ["-e", "process.stdin.resume();setInterval(()=>{},1000)"],
        }
      }
    },
    execution: {
workerResources: { "default": { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  });
  const manager = new ExecutionToolManager({
    pi: {
      registerTool(tool: { name: string; execute?: (...args: any[]) => Promise<Record<string, any>> }) { tools.push(tool); },
      registerCommand() {},
      setToolActive() {},
      getActiveTools: () => activeNames,
    },
    config,
    state: createState(),
    cwd: () => process.cwd(),
  });
  manager.sync();
  try {
    const start = tools.find((tool) => tool.name === "SubtasksStart");
    assert.ok(start?.execute);
    const result = await start.execute("catalog-bootstrap", {
      tasks: [{ title: "Catalog", instructions: "Wait", acceptanceCriteria: ["Catalog captured"] }],
    }, undefined, undefined, {});
    return result.details.tasks[0].definition.executorToolCatalog as ExecutorToolCatalog;
  } finally {
    await manager.shutdown();
  }
}

test("parent ceilings give research children GitRead and never execute children (#73)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gitread-children-"));
  try {
    process.env.PI_REVIEW_GATE_CONFIG = await writeConfig(dir);
    delete process.env.PI_REVIEW_GATE_DISABLED;

    // The parent's authoritative active snapshot carries GitRead, as the
    // plan/research top-level mode or a research worker would.
    const tools: Array<{ name: string; execute?: (...args: any[]) => Promise<Record<string, any>> }> = [];
    const activeNames = ["read", "edit", GIT_READ_TOOL_NAME, ...webToolNames, "ShellList", ...executionToolNames];
    const config = normalizeConfig({
      enabled: true,
      review: { activeReviewers: [] },
      externalAgents: {
        "fake": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: ["-e", "process.stdin.resume();setInterval(()=>{},1000)"],
          }
        },
        // codex-cli is research-eligible (workerResourceSupportsResearch);
        // the idle command never answers, which is fine — start only spawns.
        "fake-research": {
          adapter: "codex-cli",
          command: process.execPath,
          args: ["-e", "process.stdin.resume();setInterval(()=>{},1000)"],
          execution: {},
        }
      },
      execution: {
workerResources: {
  "default": { selection: { source: "external", id: "fake" }, maxConcurrent: 1 },
  "researcher": { selection: { source: "external", id: "fake-research" }, maxConcurrent: 1 },
},
  routes: { execute: [{ resourceId: "default" }], research: [{ resourceId: "researcher" }] },
    },
    });
    const manager = new ExecutionToolManager({
      pi: {
        registerTool(tool: { name: string; execute?: (...args: any[]) => Promise<Record<string, any>> }) { tools.push(tool); },
        registerCommand() {},
        setToolActive() {},
        getActiveTools: () => activeNames,
      },
      config,
      state: createState(),
      cwd: () => process.cwd(),
    });
    manager.sync();
    try {
      const start = tools.find((tool) => tool.name === "SubtasksStart");
      assert.ok(start?.execute);
      const task = { title: "Catalog", instructions: "Wait", acceptanceCriteria: ["Catalog captured"] };

      const research = await start.execute("research-catalog", { kind: "research", tasks: [task] }, undefined, undefined, {});
      assert.equal(research.isError, false);
      const researchCatalog = (research.details as any).tasks[0].definition.executorToolCatalog as ExecutorToolCatalog;
      assert.ok(researchCatalog.allowedToolCatalog.includes(GIT_READ_TOOL_NAME), "research ceiling carries GitRead");
      assert.ok(researchCatalog.initialActiveTools.includes(GIT_READ_TOOL_NAME), "research children start with it active, no tool_search step");

      const execute = await start.execute("execute-catalog", { kind: "execute", tasks: [task] }, undefined, undefined, {});
      assert.equal(execute.isError, false);
      const executeCatalog = (execute.details as any).tasks[0].definition.executorToolCatalog as ExecutorToolCatalog;
      assert.equal(executeCatalog.allowedToolCatalog.includes(GIT_READ_TOOL_NAME), false, "execute ceiling never carries GitRead");
      assert.equal(executeCatalog.initialActiveTools.includes(GIT_READ_TOOL_NAME), false);

      // A model-supplied task catalog is rejected at request normalization
      // (tasks carry only title/instructions/acceptanceCriteria/relevantContext),
      // so no child can widen or reshape its durable ceiling; the parent
      // snapshot stays authoritative.
      const rejected = await start.execute("explicit-gitread", {
        kind: "execute",
        tasks: [{
          ...task,
          executorToolCatalog: { allowedToolCatalog: ["read", GIT_READ_TOOL_NAME], initialActiveTools: [GIT_READ_TOOL_NAME] },
        }],
      }, undefined, undefined, {});
      assert.equal(rejected.isError, true);
      // The subset invariant itself fails closed for any internal caller: an
      // initial set naming GitRead is only valid where the allowed ceiling admits it.
      assert.throws(
        () => createExecutorToolCatalog(["read"], [GIT_READ_TOOL_NAME]),
        /initial active tools must be a subset/,
      );
    } finally {
      await manager.shutdown();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PI_REVIEW_GATE_DISABLED still short-circuits activation before executor-role registration", async () => {
  // Documents the kill-switch behavior that previously broke Pi executor
  // children: when the disablement reaches the child, activate() returns
  // before the executor-role branch and no web tools are registered.
  const dir = await mkdtemp(join(tmpdir(), "pi-review-executor-disabled-"));
  try {
    process.env.PI_REVIEW_GATE_CONFIG = await writeConfig(dir);
    process.env.PI_REVIEW_GATE_DISABLED = "1";
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";

    const { pi, captured } = captureHost();
    await activate(pi);

    assert.equal(captured.tools.size, 0, "disabled activation must not register any tools");
    assert.deepEqual([...captured.hooks.keys()], []);
    assert.match(captured.notices.join("\n"), /review gate: disabled/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
