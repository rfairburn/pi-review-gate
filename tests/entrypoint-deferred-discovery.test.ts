// Extension entrypoint activation and deferred-discovery suites: fail-closed
// startup registration, the conservative active tool set, the deferred
// discovery surface (tool_search inventory and activations), and per-session
// isolation of deferred authorization across API recreation.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activate } from "../src/index";
import { reapAll } from "../src/background-shell";
import { resolveCompletionSkillPath } from "../src/activation/completion-guidance";
import {
  backgroundShellToolNames,
  escapeRegExp,
  executionToolNames,
  indexTestConfig,
  trigger,
  triggerResults,
  webToolNames,
  testActivation,
} from "./entrypoint-harness";
test("unsupported configuration warns and still registers normal tools and settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-legacy-config-fail-closed-"));
  try {
    const configPath = join(dir, "review-gate.json");
    // Unsupported input is not interpreted, but must not abort startup.
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      decider: {
        id: "fake",
        adapter: "generic-cli",
        command: process.execPath,
        timeoutMs: 5000,
      },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const notices: string[] = [];
    const commands: string[] = [];
    const tools: string[] = [];
    const registeredTools = new Map<string, { name: string; description?: string }>([
      ["read", { name: "read", description: "Read files." }],
    ]);
    let activeTools = ["read"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string) { commands.push(name); },
      registerTool(tool: { name: string; description?: string }) {
        tools.push(tool.name);
        registeredTools.set(tool.name, tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return [...activeTools];
      },
      getAllTools() {
        assertRuntime();
        return [...registeredTools.values()];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = next;
      },
      notify(message: string) { notices.push(message); },
    };

    await activate(pi, testActivation());
    assert.match(notices.join("\n"), /config warning: decider is invalid or unsupported/);
    assert.ok(commands.includes("review-settings"));
    assert.ok(tools.includes("ApplyPatch"));
    assert.ok(hooks.has("session_start"));
    runtimeInitialized = true;
    const sessionContext = { cwd: dir, ui: {}, sessionManager: {} };
    await trigger(hooks, "session_start", { cwd: dir }, sessionContext);
    const callId = "config-warning-read";
    const input = { path: configPath };
    await trigger(hooks, "message_end", {
      message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: input }] },
    });
    const results = await triggerResults(hooks, "tool_call", {
      cwd: dir,
      toolCallId: callId,
      toolName: "read",
      input,
    });
    assert.ok(results.every((result) => !(result as { block?: boolean } | undefined)?.block));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("session_start keeps launch-authorized native discovery active in the conservative active set (#71)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-discovery-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      review: { activeReviewers: [] },
      externalAgents: {
        "fake": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1" as const }
        }
      },
      execution: {
        workerResources: { "default": { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
      },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    // Pi's default startup registers discovery without initially activating it.
    let activeTools = ["read", "bash", "edit"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const registeredTools: Array<{ name: string; description?: string }> = [];
    const registeredDiscovery = [
      { name: "grep", description: "Search file contents." },
      { name: "find", description: "Find files." },
      { name: "ls", description: "List directory entries." },
    ];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand() {},
      registerTool(tool: { name: string; description?: string }) {
        // Pi replaces a same-name registration in place (documented override
        // path); an already-active tool is not re-activated.
        const existing = registeredTools.findIndex((candidate) => candidate.name === tool.name);
        if (existing >= 0) registeredTools.splice(existing, 1, tool);
        else registeredTools.push(tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return activeTools;
      },
      getAllTools() {
        assertRuntime();
        return [
          { name: "read", description: "Read files." },
          { name: "bash", description: "Run shell commands." },
          { name: "edit", description: "Edit files." },
          ...registeredDiscovery,
          ...registeredTools,
        ];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = next;
      },
      notify() {},
    };

    await activate(pi, testActivation());
    runtimeInitialized = true;
    await trigger(hooks, "session_start", { cwd: dir }, { cwd: dir, ui: {}, sessionManager: {} });
    for (const name of ["grep", "find", "ls"]) {
      assert.ok(activeTools.includes(name), `${name} is active from the first request`);
    }
    // The conservative set keeps the discovery trio alongside the loader and
    // execution controls; a mode switch retains them (covered role-level).
    assert.deepEqual(activeTools, [
      "read", "grep", "find", "ls", "bash", "edit", "ApplyPatch", "SubtasksStart", "tool_search",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session_start captures execution tools before applying the conservative deferred set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-runtime-start-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      review: { activeReviewers: [] },
      externalAgents: {
        "fake": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1" }
        }
      },
      execution: {
workerResources: { "default": { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
      },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    let reviewSettingsHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const registeredTools: Array<{ name: string; description?: string }> = [];
    let activeTools = ["read", "bash", "edit"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        if (name === "review-settings") reviewSettingsHandler = options.handler;
      },
      registerTool(tool: { name: string; description?: string }) {
        // Pi replaces a same-name registration in place (documented override
        // path), so a description refresh keeps the original position.
        const existing = registeredTools.findIndex((candidate) => candidate.name === tool.name);
        if (existing >= 0) registeredTools.splice(existing, 1, tool);
        else registeredTools.push(tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return activeTools;
      },
      getAllTools() {
        assertRuntime();
        return [
          { name: "read", description: "Read files." },
          { name: "bash", description: "Run shell commands." },
          { name: "edit", description: "Edit files." },
          ...registeredTools,
        ];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = next;
      },
      notify() {},
    };

    await activate(pi, testActivation());
    // Late registration (#279 follow-up): the loader is NOT registered at
    // factory time, so Pi's load-time replaceable-builtin collision pass sees
    // no competing tool_search definition.
    assert.deepEqual(registeredTools.map((tool) => tool.name), [
      ...webToolNames, "ApplyPatch", "GitRead", ...backgroundShellToolNames, "AskUserQuestion", "YouShouldKnow",
    ]);

    runtimeInitialized = true;
    const sessionContext = { cwd: dir, ui: {}, sessionManager: {} };
    await trigger(hooks, "session_start", { cwd: dir }, sessionContext);
    // The loader joins at session start after the execution tools are synced
    // and before the authorization capture.
    assert.deepEqual(registeredTools.map((tool) => tool.name), [
      ...webToolNames, "ApplyPatch", "GitRead", ...backgroundShellToolNames, "AskUserQuestion", "YouShouldKnow", ...executionToolNames, "tool_search",
    ]);
    const deferredActive = ["read", "bash", "edit", "ApplyPatch", "SubtasksStart", "tool_search"];
    assert.deepEqual(activeTools, deferredActive);

    // The registered tool_search description itself discloses the deferred
    // discovery set — authorized minus baseline-loaded — comma-delimited.
    const searchDefinition = registeredTools.find((tool) => tool.name === "tool_search");
    const expectedDiscovery = [
      "AskUserQuestion", "YouShouldKnow", ...webToolNames, ...backgroundShellToolNames,
      ...executionToolNames.filter((name) => name !== "SubtasksStart"),
    ].sort();
    assert.match(searchDefinition?.description ?? "", new RegExp(`Authorized tool names: ${expectedDiscovery.map(escapeRegExp).join(", ")}\\.$`));
    assert.doesNotMatch(searchDefinition?.description ?? "", /parameters|properties/);

    const toggleDeferredTools = async () => {
      assert.ok(reviewSettingsHandler);
      let rootVisits = 0;
      let toolsVisits = 0;
      await reviewSettingsHandler("", {
        ui: {
          select: async (title: string, options: string[]) => {
            if (title === "Tools") {
              if (toolsVisits++ === 0) return options.find((option) => option.startsWith("Deferred Pi tools"));
              return "Back";
            }
            if (title !== "Review settings") return undefined;
            if (rootVisits++ === 0) return options.find((option) => option.startsWith("Tools"));
            return "Save changes";
          },
          notify() {},
        },
      });
    };
    await toggleDeferredTools();
    const fullAuthorized = [
      "read", "bash", "edit", ...webToolNames, "ApplyPatch", ...backgroundShellToolNames,
      "AskUserQuestion", "YouShouldKnow", ...executionToolNames,
    ];
    assert.deepEqual(activeTools, [...fullAuthorized, "tool_search"], "saving Off immediately activates the complete local catalog");
    await toggleDeferredTools();
    assert.deepEqual(activeTools, deferredActive, "saving On immediately restores the conservative local catalog");

    pi.registerTool({ name: "LateIdleTool", description: "Registered while the model is idle." });
    assert.ok(activeTools.includes("LateIdleTool"));
    const beforeStart = await triggerResults(hooks, "before_agent_start", { cwd: dir, systemPrompt: "native orchestrator prompt" });
    assert.ok(beforeStart.some((value) => typeof (value as { systemPrompt?: unknown }).systemPrompt === "string"));
    const inventory = JSON.stringify(beforeStart);
    assert.match(inventory, /native orchestrator prompt/);
    // The startup inventory is the stable deferred discovery set only:
    // baseline-loaded tools (read/bash/edit/ApplyPatch/SubtasksStart) and
    // tool_search itself are omitted, every deferred discovery tool is
    // listed with its compact canonical purpose.
    const discoveryNames = [
      "AskUserQuestion", "YouShouldKnow", ...webToolNames, ...backgroundShellToolNames,
      ...executionToolNames.filter((name) => name !== "SubtasksStart"),
    ];
    for (const name of discoveryNames) {
      assert.match(inventory, new RegExp(escapeRegExp(`\\"${name}\\"`)));
    }
    // GitRead is mode-pinned (absent outside plan/research), never a deferred
    // discovery target in either state.
    for (const baselineName of ["read", "bash", "edit", "ApplyPatch", "SubtasksStart", "tool_search", "GitRead"]) {
      assert.doesNotMatch(inventory, new RegExp(escapeRegExp(`\\"${baselineName}\\"`)));
    }
    assert.match(inventory, /exact name/);
    assert.match(inventory, /next turn/);
    // Compact canonical purposes are part of the inventory; schemas never
    // appear. A newly registered live registry name joins top-level discovery,
    // but remains inactive until tool_search explicitly loads it.
    assert.match(inventory, /Search the public web/);
    assert.match(inventory, /LateIdleTool/);
    assert.doesNotMatch(inventory, /parameters|properties/);
    assert.equal(activeTools.includes("LateIdleTool"), false, "request boundary removes the host's late auto-activation");

    // #388: Pi 1.2 discriminates the run start. An explicit "user" prompt
    // keeps the identical injection; a run started by an idle custom message
    // still reasserts the authorization boundary but receives no inventory,
    // operating-mode, critical, or completion prompt (pre-1.2 hosts never ran
    // this hook for such runs).
    const userStart = await triggerResults(hooks, "before_agent_start", {
      cwd: dir, messageType: "user", prompt: "hi", images: [], systemPrompt: "native orchestrator prompt",
    });
    assert.equal(JSON.stringify(userStart), inventory, "an explicit user run keeps the legacy injection byte-for-byte");
    pi.registerTool({ name: "LateCustomRunTool", description: "Registered before a custom-message run." });
    assert.ok(activeTools.includes("LateCustomRunTool"));
    const customStart = await triggerResults(hooks, "before_agent_start", {
      cwd: dir,
      messageType: "custom",
      message: { role: "custom", customType: "pi-review-background-ready", content: "resume", display: true },
      systemPrompt: "native orchestrator prompt",
    });
    assert.ok(customStart.every((value) => value === undefined), `no model-facing injection on a custom run: ${JSON.stringify(customStart)}`);
    assert.equal(activeTools.includes("LateCustomRunTool"), false, "a custom run still reasserts the captured boundary");

    pi.registerTool({ name: "LateToolResultTool", description: "Registered during a tool execution." });
    assert.ok(activeTools.includes("LateToolResultTool"));
    await trigger(hooks, "tool_result", { cwd: dir, toolName: "read", input: {}, isError: false });
    assert.equal(activeTools.includes("LateToolResultTool"), false, "tool-result boundary removes widening before the next request");
    const executeDescription = registeredTools.find((tool) => tool.name === "tool_search")?.description ?? "";

    const searchTools = registeredTools.find((tool) => tool.name === "tool_search") as {
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    } | undefined;
    assert.ok(searchTools?.execute);
    const result = await searchTools.execute("load-add", { query: "add tasks to existing execution" });
    assert.equal(result.isError, false);
    assert.deepEqual((result.details as { activated: string[] }).activated, ["SubtasksAdd"]);
    assert.deepEqual(activeTools, ["read", "bash", "edit", "ApplyPatch", "SubtasksStart", "tool_search", "SubtasksAdd"]);

    // A mode switch is a legitimate permission-boundary change: both discovery
    // surfaces rebuild from the live mode ceiling (write-capable and
    // execution-control names disappear), and switching back restores the
    // execute baseline byte-for-byte despite the SubtasksAdd activation.
    const selectOperatingMode = async (label: string) => {
      assert.ok(reviewSettingsHandler);
      let rootVisits = 0;
      await reviewSettingsHandler("", {
        ui: {
          select: async (title: string, options: string[]) => {
            if (title === "Review settings") return rootVisits++ === 0
              ? options.find((option) => option.startsWith("Operating mode"))
              : "Save changes";
            if (title === "Operating mode") return options.find((option) => option.startsWith(label));
            throw new Error(`Unexpected menu: ${title}`);
          },
          notify() {},
        },
      });
    };
    await selectOperatingMode("Plan/research");
    const researchInventory = JSON.stringify(await triggerResults(hooks, "before_agent_start", { cwd: dir }));
    // Scope to the inventory segment: the mode prompt prose legitimately
    // names tools; only the discovery list must drop them.
    const researchSegment = researchInventory.match(/Authorized tool names with purpose:.*?If an authorized/)?.[0] ?? "";
    assert.match(researchSegment, new RegExp(escapeRegExp(`\\"SubtasksInspect\\" (`)));
    assert.match(researchSegment, new RegExp(escapeRegExp(`\\"WebSearch\\" (`)));
    assert.doesNotMatch(researchSegment, /SubtasksAdd|ShellStart|BrowserClick|SubtasksSteer/);
    // #73: GitRead is active in plan/research but never listed as a deferred
    // discovery target; the search loader agrees.
    assert.ok(activeTools.includes("GitRead"), "GitRead is active in plan/research without search activation");
    assert.doesNotMatch(researchSegment, /GitRead/);
    assert.doesNotMatch(registeredTools.find((tool) => tool.name === "tool_search")?.description ?? "", /GitRead/);
    const researchSearch = registeredTools.find((tool) => tool.name === "tool_search");
    assert.doesNotMatch(researchSearch?.description ?? "", /SubtasksAdd|ShellStart|BrowserClick/);
    assert.match(researchSearch?.description ?? "", /SubtasksInspect, SubtasksWatch, WebFetch, WebSearch\.$/);

    await selectOperatingMode("Prefer orchestration");
    const restoredInventory = JSON.stringify(await triggerResults(hooks, "before_agent_start", { cwd: dir }));
    const restoredSegment = restoredInventory.match(/Authorized tool names with purpose:.*?If an authorized/)?.[0] ?? "";
    assert.match(restoredSegment, new RegExp(escapeRegExp(`\\"SubtasksAdd\\" (`)));
    assert.equal(registeredTools.find((tool) => tool.name === "tool_search")?.description, executeDescription);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred authorization survives API recreation and remains isolated per Pi session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-deferred-sessions-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      review: { activeReviewers: [] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    type ToolDefinition = {
      name: string;
      description?: string;
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    };
    const createBacking = (sessionTool: string) => ({
      definitions: new Map<string, ToolDefinition>([
        ["read", { name: "read", description: "Read files." }],
        ["bash", { name: "bash", description: "Run shell commands." }],
        ["edit", { name: "edit", description: "Edit files." }],
        [sessionTool, { name: sessionTool, description: `Authorized only for ${sessionTool}.` }],
      ]),
      active: ["read", "bash", "edit", sessionTool],
    });
    const createWrapper = (backing: ReturnType<typeof createBacking>) => {
      const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const pi = {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          hooks.set(name, [...(hooks.get(name) ?? []), handler]);
        },
        registerCommand() {},
        registerTool(definition: ToolDefinition) {
          backing.definitions.set(definition.name, definition);
          if (!backing.active.includes(definition.name)) backing.active.push(definition.name);
        },
        getActiveTools: () => [...backing.active],
        getAllTools: () => [...backing.definitions.values()],
        setActiveTools(names: string[]) { backing.active = [...names]; },
        notify() {},
      };
      return { hooks, pi };
    };
    const executeSearch = async (backing: ReturnType<typeof createBacking>, query: string) => {
      const search = backing.definitions.get("tool_search");
      assert.ok(search?.execute);
      return search.execute("search", { query });
    };

    const sessionAIdentity = {};
    const backingA = createBacking("SessionAOnly");
    const firstA = createWrapper(backingA);
    await activate(firstA.pi, testActivation());
    const contextA = { cwd: dir, ui: {}, sessionManager: sessionAIdentity };
    await trigger(firstA.hooks, "session_start", { cwd: dir }, contextA);

    firstA.pi.registerTool({ name: "SessionALate", description: "Registered after authorization capture." });
    const reloadedA = createWrapper(backingA);
    assert.notEqual(reloadedA.pi, firstA.pi, "reload recreates the ExtensionAPI wrapper");
    await activate(reloadedA.pi, testActivation());
    const reloadedContextA = { cwd: dir, ui: {}, sessionManager: sessionAIdentity };
    assert.notEqual(reloadedContextA, contextA, "reload recreates the ExtensionContext wrapper");
    await trigger(reloadedA.hooks, "session_start", { cwd: dir }, reloadedContextA);
    assert.equal(backingA.active.includes("SessionALate"), false);
    const originalA = await executeSearch(backingA, "SessionAOnly");
    assert.deepEqual((originalA.details as { activated: string[] }).activated, ["SessionAOnly"]);
    const lateA = await executeSearch(backingA, "SessionALate");
    assert.deepEqual((lateA.details as { activated: string[] }).activated, ["SessionALate"],
      "a new live registry name joins its retained top-level session boundary");
    assert.ok(backingA.active.includes("SessionALate"));

    const sessionBIdentity = {};
    const backingB = createBacking("SessionBOnly");
    const sessionB = createWrapper(backingB);
    await activate(sessionB.pi, testActivation());
    const contextB = { cwd: dir, ui: {}, sessionManager: sessionBIdentity };
    await trigger(sessionB.hooks, "session_start", { cwd: dir }, contextB);
    const ownB = await executeSearch(backingB, "SessionBOnly");
    assert.deepEqual((ownB.details as { activated: string[] }).activated, ["SessionBOnly"]);
    const foreignA = await executeSearch(backingB, "SessionAOnly");
    assert.deepEqual((foreignA.details as { activated: string[] }).activated, []);
    const foreignLateA = await executeSearch(backingB, "SessionALate");
    assert.deepEqual((foreignLateA.details as { activated: string[] }).activated, [],
      "late registry authority remains isolated to session A");
    assert.equal(backingB.active.includes("SessionAOnly"), false);
    assert.equal(backingB.active.includes("SessionALate"), false);
  } finally {
    reapAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitRead registers in the top-level runtime and follows the operating mode end to end (#73)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gitread-entrypoint-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      operatingMode: "plan-research",
      review: { activeReviewers: [] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    let reviewSettingsHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    let activeTools = ["read", "bash", "edit"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const registeredTools: Array<{ name: string; description?: string }> = [];
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        if (name === "review-settings") reviewSettingsHandler = options.handler;
      },
      registerTool(tool: { name: string; description?: string }) {
        const existing = registeredTools.findIndex((candidate) => candidate.name === tool.name);
        if (existing >= 0) registeredTools.splice(existing, 1, tool);
        else registeredTools.push(tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return activeTools;
      },
      getAllTools() {
        assertRuntime();
        return [
          { name: "read", description: "Read files." },
          { name: "bash", description: "Run shell commands." },
          { name: "edit", description: "Edit files." },
          ...registeredTools,
        ];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = next;
      },
      notify() {},
    };

    await activate(pi, testActivation());
    // #73: GitRead registers in the top-level runtime before authorization capture.
    assert.ok(registeredTools.some((tool) => tool.name === "GitRead"), "GitRead registered at activation");

    runtimeInitialized = true;
    const sessionContext = { cwd: dir, ui: {}, sessionManager: {} };
    await trigger(hooks, "session_start", { cwd: dir }, sessionContext);

    // plan/research (from config): active from the first request even with
    // deferred tools enabled, and never disclosed as a deferred target.
    assert.deepEqual(activeTools, ["read", "tool_search", "GitRead"]);
    const beforePlan = await triggerResults(hooks, "before_agent_start", { cwd: dir });
    const planInventory = JSON.stringify(beforePlan);
    assert.doesNotMatch(planInventory, /\\\"GitRead\\\"/);

    const searchTools = () => registeredTools.find((tool) => tool.name === "tool_search") as {
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
      description?: string;
    };
    assert.ok(searchTools().execute);
    const planDescription = searchTools().description ?? "";
    assert.doesNotMatch(planDescription, /GitRead/);
    const exactPlan = await searchTools().execute!("gitread-plan", { query: "GitRead" });
    assert.equal(exactPlan.isError, false);
    assert.deepEqual((exactPlan.details as { activated: string[] }).activated, []);
    assert.match(JSON.stringify(exactPlan), /already active/);

    const selectOperatingMode = async (label: string) => {
      assert.ok(reviewSettingsHandler);
      let rootVisits = 0;
      await reviewSettingsHandler("", {
        ui: {
          select: async (title: string, options: string[]) => {
            if (title === "Review settings") return rootVisits++ === 0
              ? options.find((option) => option.startsWith("Operating mode"))
              : "Save changes";
            if (title === "Operating mode") return options.find((option) => option.startsWith(label));
            throw new Error(`Unexpected menu: ${title}`);
          },
          notify() {},
        },
      });
    };

    // Switching to orchestration removes GitRead from the active set, the
    // inventory, and search; it cannot be matched or activated there.
    await selectOperatingMode("Prefer orchestration");
    assert.equal(activeTools.includes("GitRead"), false, "mode switch strips GitRead");
    const executeDescription = searchTools().description ?? "";
    assert.doesNotMatch(executeDescription, /GitRead/);
    const exactExecute = await searchTools().execute!("gitread-execute", { query: "GitRead" });
    assert.deepEqual((exactExecute.details as { activated: string[] }).activated, []);
    assert.match(JSON.stringify(exactExecute), /No authorized tools matched/);

    // Switching back restores activity and the byte-for-byte plan description.
    await selectOperatingMode("Plan/research");
    assert.ok(activeTools.includes("GitRead"), "mode switch back restores GitRead");
    assert.equal(searchTools().description, planDescription);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("completion guidance requires its setting and live authorized YouShouldKnow discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-completion-guidance-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      youShouldKnow: { enabled: true, completionGuidance: true },
      review: { activeReviewers: [] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const registeredTools = new Map<string, {
      name: string;
      description?: string;
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    }>();
    let settingsHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    let activeTools = ["read", "bash", "edit"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        if (name === "review-settings") settingsHandler = options.handler;
      },
      registerTool(tool: { name: string; description?: string; execute?: (id: string, params: unknown) => Promise<Record<string, unknown>> }) {
        registeredTools.set(tool.name, tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return [...activeTools];
      },
      getAllTools() {
        assertRuntime();
        return [
          { name: "read", description: "Read files." },
          { name: "bash", description: "Run shell commands." },
          { name: "edit", description: "Edit files." },
          ...registeredTools.values(),
        ];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = [...next];
      },
      notify() {},
    };

    await activate(pi, testActivation());
    runtimeInitialized = true;
    const sessionContext = { cwd: dir, ui: {}, sessionManager: {} };
    await trigger(hooks, "session_start", { cwd: dir }, sessionContext);

    const completionSkillPath = resolveCompletionSkillPath();
    assert.ok(completionSkillPath, "the packaged or launcher-installed skill is present");
    // The prompt helper serializes the hook results with JSON.stringify and
    // production embeds JSON.stringify(skillPath), so the serialized prompt
    // carries the path's JSON encoding verbatim. Asserting the exact encoded,
    // quoted path matches byte-for-byte on every host, where the raw path's
    // single backslashes could never appear in a Windows double-encoding.
    const encodedCompletionSkillPath =
      JSON.stringify(JSON.stringify(completionSkillPath)).slice(1, -1);
    const prompt = async () => JSON.stringify(await triggerResults(hooks, "before_agent_start", {
      cwd: dir,
      systemPrompt: "native orchestrator prompt",
    }));
    const search = () => {
      const tool = registeredTools.get("tool_search");
      assert.ok(tool?.execute);
      return tool.execute;
    };
    const saveToggle = async (label: string) => {
      assert.ok(settingsHandler);
      let rootVisits = 0;
      let toolsVisits = 0;
      await settingsHandler("", {
        ui: {
          select: async (title: string, options: string[]) => {
            if (title === "Review settings") {
              if (rootVisits++ === 0) {
                const option = options.find((candidate) => candidate.startsWith("Tools"));
                assert.ok(option, `missing Tools row: ${options.join(" | ")}`);
                return option;
              }
              return "Save changes";
            }
            if (title === "Tools") {
              if (toolsVisits++ === 0) {
                const option = options.find((candidate) => candidate.startsWith(label));
                assert.ok(option, `missing setting ${label}: ${options.join(" | ")}`);
                return option;
              }
              return "Back";
            }
            throw new Error(`Unexpected menu: ${title}`);
          },
          input: async () => undefined,
          confirm: async () => false,
          notify() {},
        },
      });
    };

    const initiallyEnabled = await prompt();
    assert.match(initiallyEnabled, /native orchestrator prompt/);
    assert.ok(initiallyEnabled.includes(encodedCompletionSkillPath), "enabled guidance points to the installed/package skill");

    await saveToggle("Completion guidance");
    const guidanceOff = await prompt();
    assert.doesNotMatch(guidanceOff, /pi-review-gate-completion|meaningful completion point/);
    assert.match(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/, "turning guidance off leaves the tool discoverable");
    const enabledSearch = await search()("guidance-off-search", { query: "YouShouldKnow" });
    const enabledSearchDetails = enabledSearch.details as { activated: string[]; alreadyActive: string[]; matched: string[] };
    assert.ok(
      [...enabledSearchDetails.activated, ...enabledSearchDetails.alreadyActive].includes("YouShouldKnow"),
      `guidance-off keeps the tool searchable: ${JSON.stringify(enabledSearchDetails)}`,
    );
    assert.ok(activeTools.includes("YouShouldKnow"), "guidance-off preserves authorized tool activation");

    await saveToggle("YouShouldKnow notices");
    assert.equal(activeTools.includes("YouShouldKnow"), false, "availability-off removes the tool from the active set");
    assert.doesNotMatch(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/, "availability-off removes it from discovery");
    const disabledSearch = await search()("availability-off-search", { query: "YouShouldKnow" });
    assert.deepEqual((disabledSearch.details as { activated: string[] }).activated, []);
    for (const [label, extra] of [
      ["direct", {}],
      ["nested", { parentToolCallId: "parent-call" }],
    ] as const) {
      const decision = await triggerResults(hooks, "tool_call", {
        cwd: dir,
        toolCallId: `availability-off-${label}`,
        toolName: "YouShouldKnow",
        input: {},
        ...extra,
      });
      assert.ok(decision.some((value) => (value as { block?: unknown } | undefined)?.block === true), `${label} calls are rejected live`);
    }
    const featureOffPrompt = await prompt();
    assert.doesNotMatch(featureOffPrompt, /pi-review-gate-completion|meaningful completion point/);

    await saveToggle("Completion guidance");
    const guidanceOnWithoutTool = await prompt();
    assert.doesNotMatch(guidanceOnWithoutTool, /pi-review-gate-completion|meaningful completion point/, "notice availability off suppresses the prompt even when guidance is on");
    assert.doesNotMatch(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/);
    const stillUnavailable = await search()("guidance-on-tool-off", { query: "YouShouldKnow" });
    assert.deepEqual((stillUnavailable.details as { activated: string[] }).activated, []);
    const guidanceDoesNotGrantAuthority = await triggerResults(hooks, "tool_call", {
      cwd: dir,
      toolCallId: "guidance-does-not-grant-authority",
      toolName: "YouShouldKnow",
      input: {},
    });
    assert.ok(guidanceDoesNotGrantAuthority.some((value) => (value as { block?: unknown } | undefined)?.block === true));

    await saveToggle("YouShouldKnow notices");
    assert.match(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/, "re-enabling restores discovery within the original authorization ceiling");
    const restoredSearch = await search()("availability-restored-search", { query: "YouShouldKnow" });
    const restoredDetails = restoredSearch.details as { activated: string[]; alreadyActive: string[]; matched: string[] };
    assert.ok(
      [...restoredDetails.activated, ...restoredDetails.alreadyActive].includes("YouShouldKnow"),
      `re-enabled tool is available through search: ${JSON.stringify(restoredDetails)}`,
    );
    const guidanceRestored = await prompt();
    assert.ok(guidanceRestored.includes(encodedCompletionSkillPath), "the prompt returns when both settings and authorized discovery allow it");

    const selectOperatingMode = async (label: string) => {
      assert.ok(settingsHandler);
      let rootVisits = 0;
      await settingsHandler("", {
        ui: {
          select: async (title: string, options: string[]) => {
            if (title === "Review settings") return rootVisits++ === 0
              ? options.find((option) => option.startsWith("Operating mode"))
              : "Save changes";
            if (title === "Operating mode") return options.find((option) => option.startsWith(label));
            throw new Error(`Unexpected menu: ${title}`);
          },
          notify() {},
        },
      });
    };
    await selectOperatingMode("Plan/research");
    assert.doesNotMatch(await prompt(), /pi-review-gate-completion|meaningful completion point/, "plan/research mode suppresses completion guidance when the tool is not visible");
    assert.doesNotMatch(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/, "plan/research mode excludes YouShouldKnow from discovery");
    await selectOperatingMode("Prefer orchestration");
    assert.ok((await prompt()).includes(encodedCompletionSkillPath), "guidance returns when the live mode-visible authorized tool returns");
  } finally {
    await reapAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("completion guidance is omitted when Pi's launch authorization excludes YouShouldKnow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-completion-launch-ceiling-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      youShouldKnow: { enabled: true, completionGuidance: true },
      review: { activeReviewers: [] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const registeredTools = new Map<string, {
      name: string;
      description?: string;
      execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    }>();
    let activeTools = ["read", "bash", "edit"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand() {},
      registerTool(tool: { name: string; description?: string; execute?: (id: string, params: unknown) => Promise<Record<string, unknown>> }) {
        registeredTools.set(tool.name, tool);
        // Model Pi's explicit launch restriction (--tools/--exclude-tools)
        // excluding this tool: real Pi drops such a registration from its
        // registry (getAllTools below), so it is neither activated nor
        // listed. #421: mere inactivity would NOT exclude it at top level.
        if (tool.name !== "YouShouldKnow" && !activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return [...activeTools];
      },
      getAllTools() {
        assertRuntime();
        return [
          { name: "read", description: "Read files." },
          { name: "bash", description: "Run shell commands." },
          { name: "edit", description: "Edit files." },
          ...[...registeredTools.values()].filter((tool) => tool.name !== "YouShouldKnow"),
        ];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = [...next];
      },
      notify() {},
    };

    await activate(pi, testActivation());
    runtimeInitialized = true;
    const sessionContext = { cwd: dir, ui: {}, sessionManager: {} };
    await trigger(hooks, "session_start", { cwd: dir }, sessionContext);

    const completionSkillPath = resolveCompletionSkillPath();
    assert.ok(completionSkillPath, "the packaged or launcher-installed skill is present");
    const beforeAgentStart = await triggerResults(hooks, "before_agent_start", {
      cwd: dir,
      systemPrompt: "native orchestrator prompt",
    });
    const prompt = JSON.stringify(beforeAgentStart);
    assert.match(prompt, /native orchestrator prompt/);
    assert.doesNotMatch(prompt, /pi-review-gate-completion|meaningful completion point/);
    assert.doesNotMatch(registeredTools.get("tool_search")?.description ?? "", /YouShouldKnow/);
  } finally {
    await reapAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("top-level settings deny applies end to end: declarations, block reasons, early not-found clarification, and the pre-deny picker (#434)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-deny-entry-"));
  try {
    const configPath = join(dir, "review-gate.json");
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      tools: { topLevelDeny: ["SyntheticNotice", "read"], executorDeny: [] },
      review: { activeReviewers: [] },
    }), "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    let settingsHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    // A synthetic third-party tool, launch-active, that the settings deny covers.
    const externalTools = [
      { name: "read", description: "Read files." },
      { name: "bash", description: "Run shell commands." },
      { name: "edit", description: "Edit files." },
      { name: "SyntheticNotice", description: "Send a synthetic notice." },
    ];
    const registeredTools: Array<{ name: string; description?: string }> = [];
    let activeTools = ["read", "bash", "edit", "SyntheticNotice"];
    let runtimeInitialized = false;
    const assertRuntime = () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
    };
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        if (name === "review-settings") settingsHandler = options.handler;
      },
      registerTool(tool: { name: string; description?: string }) {
        const existing = registeredTools.findIndex((candidate) => candidate.name === tool.name);
        if (existing >= 0) registeredTools.splice(existing, 1, tool);
        else registeredTools.push(tool);
        if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
      },
      getActiveTools() {
        assertRuntime();
        return activeTools;
      },
      getAllTools() {
        assertRuntime();
        return [...externalTools, ...registeredTools];
      },
      setActiveTools(next: string[]) {
        assertRuntime();
        activeTools = next;
      },
      notify() {},
    };

    await activate(pi, testActivation());
    runtimeInitialized = true;
    await trigger(hooks, "session_start", { cwd: dir }, { cwd: dir, ui: {}, sessionManager: {} });

    // Declarations: the denied third-party tool is removed from the model set.
    assert.equal(activeTools.includes("SyntheticNotice"), false, "a top-level denied tool is not declared");
    assert.equal(activeTools.includes("read"), false, "a top-level denied baseline tool is not declared");
    assert.ok(activeTools.includes("bash"), "ordinary authorized tools stay declared");

    // Direct call: the real tool_call hook blocks with a role-specific reason.
    const direct = await triggerResults(hooks, "tool_call", {
      cwd: dir,
      toolCallId: "deny-direct",
      toolName: "SyntheticNotice",
      input: { title: "x" },
    });
    const directBlock = direct.find((result) => (result as { block?: boolean } | undefined)?.block === true) as { reason?: string } | undefined;
    assert.ok(directBlock, "the denied direct call is blocked");
    assert.match(directBlock.reason ?? "", /"SyntheticNotice" was blocked/);
    assert.match(directBlock.reason ?? "", /is denied for the primary agent/);
    assert.match(directBlock.reason ?? "", /Top-level tools/);
    assert.match(directBlock.reason ?? "", /no operation was performed/);
    assert.match(directBlock.reason ?? "", /cannot bypass the denial/);

    // Nested/scripted (wrapper) call: same denial on the nested path.
    const nested = await triggerResults(hooks, "tool_call", {
      cwd: dir,
      toolCallId: "deny-nested",
      toolName: "SyntheticNotice",
      input: {},
      parentToolCallId: "parent-1",
    });
    const nestedBlock = nested.find((result) => (result as { block?: boolean } | undefined)?.block === true) as { reason?: string } | undefined;
    assert.ok(nestedBlock, "the denied nested call is blocked");
    assert.match(nestedBlock.reason ?? "", /nested\/scripted call/);

    // A non-denied tool is never blocked by the role deny (the duplicate-call
    // preflight is a separate guard and may refuse an identity-less direct call).
    const allowed = await triggerResults(hooks, "tool_call", {
      cwd: dir,
      toolCallId: "allow-bash",
      toolName: "bash",
      input: { command: "true" },
    });
    assert.ok(allowed.every((result) => !/settings deny/.test((result as { reason?: string } | undefined)?.reason ?? "")));

    // Pi's early not-found result for the denied name is clarified honestly.
    const replaced = await triggerResults(hooks, "message_end", {
      message: {
        role: "toolResult",
        toolCallId: "deny-direct",
        toolName: "SyntheticNotice",
        isError: true,
        content: [{ type: "text", text: "Tool SyntheticNotice not found" }],
      },
    });
    const replacement = replaced.find((result) => {
      const record = result as { message?: { content?: Array<{ text?: string }> } } | undefined;
      return typeof record?.message?.content?.[0]?.text === "string";
    }) as { message: { content: Array<{ text: string }> } } | undefined;
    assert.ok(replacement, "the early not-found toolResult is replaced with the settings explanation");
    assert.match(replacement.message.content[0]!.text, /Top-level tools/);
    assert.match(replacement.message.content[0]!.text, /no operation was performed/);

    // Picker inventory: the deny selector offers the pre-role-deny discoverable
    // catalog (so a checked row is reversible) and opening it activates nothing.
    const beforeMenu = [...activeTools];
    let rootVisits = 0;
    let toolsVisits = 0;
    assert.ok(settingsHandler);
    await settingsHandler("", {
      scopedModels: [],
      ui: {
        async select(title: string, options: string[]) {
          selectCalls.push({ title, options });
          if (title === "Review settings") {
            rootVisits += 1;
            if (rootVisits === 1) return options.find((option) => /^Tools\s/.test(option));
            return options.find((option) => option === "Cancel");
          }
          if (title === "Tools") {
            toolsVisits += 1;
            if (toolsVisits === 1) return options.find((option) => option.startsWith("Top-level tools"));
            return options.find((option) => option === "Back");
          }
          if (title.startsWith("Top-level tools")) return options.find((option) => option === "Back");
          throw new Error(`Unexpected menu: ${title} :: ${options.join(" | ")}`);
        },
        notify() {},
      },
    });
    assert.deepEqual(activeTools, beforeMenu, "opening the deny picker activates nothing");
    const picker = selectCalls.find((call) => call.title.startsWith("Top-level tools"));
    assert.ok(picker, "the top-level deny picker opened");
    assert.ok(
      picker.options.some((option) => option.startsWith("SyntheticNotice")),
      "the denied tool stays a reversible picker row while denied",
    );
    assert.ok(
      picker.options.some((option) => option.startsWith("read")),
      "the otherwise-discoverable pre-role-deny catalog is offered",
    );

    // Existing apply timing: root Escape applies the staged denial to the live
    // config and the next managed write reflects it, with no refresh or reload.
    // A denied baseline name comes back as a declaration once unchecked.
    let rootVisits2 = 0;
    let toolsVisits2 = 0;
    let pickerVisits2 = 0;
    await settingsHandler("", {
      scopedModels: [],
      ui: {
        async select(title: string, options: string[]) {
          if (title === "Review settings") {
            rootVisits2 += 1;
            if (rootVisits2 === 1) return options.find((option) => /^Tools\s/.test(option));
            if (rootVisits2 === 2) return undefined; // root Escape = session-only apply
            return options.find((option) => option === "Cancel");
          }
          if (title === "Tools") {
            toolsVisits2 += 1;
            if (toolsVisits2 === 1) return options.find((option) => option.startsWith("Top-level tools"));
            return options.find((option) => option === "Back");
          }
          if (title.startsWith("Top-level tools")) {
            pickerVisits2 += 1;
            if (pickerVisits2 === 1) {
              const row = options.find((option) => option.startsWith("read"));
              assert.ok(row && /denied/.test(row), `the denied read row is offered checked: ${options.join(" | ")}`);
              return row; // uncheck
            }
            return options.find((option) => option === "Back");
          }
          throw new Error(`Unexpected menu: ${title} :: ${options.join(" | ")}`);
        },
        notify() {},
      },
    });
    assert.ok(activeTools.includes("read"), "root Escape applies the changed top-level deny to the next model-visible tool set");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
