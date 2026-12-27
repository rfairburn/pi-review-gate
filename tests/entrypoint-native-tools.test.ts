import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { activate } from "../src/index";
import { ToolProtectionCoordinator } from "../src/tool-protection/coordinator";
import { RESEARCH_ALLOWED_TOOLS } from "../src/execution/tool";
import { EXECUTOR_TOOL_CATALOG_ENV, createExecutorToolCatalog } from "../src/execution/tool-catalog";
import {
  PI_SETTLEMENT_CHILD_ENV,
  PI_SETTLEMENT_PATH_ENV,
  PI_SETTLEMENT_SECRET_ENV,
  PI_SETTLEMENT_SESSION_ENV,
  createPiSettlementBootstrap,
  piSettlementEnvironment,
} from "../src/execution/pi-settlement-receipt";
import { reapAll } from "../src/background-shell";
import { getSessionHostSpawnCapability, SESSION_HOST_SPAWN_CAPABILITY_KEY, publishSessionHostSpawnCapability, revokeSessionHostSpawnCapability } from "../src/session-host/spawn-capability";
import {
  primeSessionHostStartupMetadata,
  SESSION_HOST_STARTUP_REQUEST_ENV,
  stageSessionHostStartupRequest,
  __test as startupRequestTest,
} from "../src/session-host/startup-request";

const CODEMODE_DEFAULT_ENV = "PI_REVIEW_GATE_CODEMODE_DEFAULT";

interface ToolDefinition {
  name: string;
  description?: string;
  exposure?: string;
  annotations?: Record<string, unknown>;
  execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
  [key: string]: unknown;
}

class NativeToolRuntime {
  readonly hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  readonly definitions = new Map<string, ToolDefinition>();
  readonly sessionManager = {};
  readonly context: { cwd: string; ui: Record<string, never>; sessionManager: object };
  readonly pi: Record<string, unknown>;
  private active: string[];
  private initialized = false;

  constructor(cwd: string, nativeTools: ToolDefinition[], active: string[]) {
    for (const tool of nativeTools) this.definitions.set(tool.name, tool);
    this.active = [...active];
    this.context = { cwd, ui: {}, sessionManager: this.sessionManager };
    this.pi = {
      on: (name: string, handler: (...args: unknown[]) => unknown) => {
        this.hooks.set(name, [...(this.hooks.get(name) ?? []), handler]);
      },
      registerTool: (tool: ToolDefinition) => {
        this.definitions.set(tool.name, tool);
        // Pi's normal registration path activates the definition unless its
        // native --tools selection has already excluded it.
        if (!this.active.includes(tool.name)) this.active.push(tool.name);
      },
      registerCommand: () => {},
      getActiveTools: () => {
        this.assertInitialized();
        return [...this.active];
      },
      getAllTools: () => {
        this.assertInitialized();
        return [...this.definitions.values()];
      },
      setActiveTools: (names: string[]) => {
        this.assertInitialized();
        this.active = [...names];
      },
      notify: () => {},
    };
  }

  start(): void {
    this.initialized = true;
  }

  activeTools(): string[] {
    this.assertInitialized();
    return [...this.active];
  }

  setNativeActive(name: string, active: boolean): void {
    this.assertInitialized();
    this.active = active
      ? [...this.active, ...(this.active.includes(name) ? [] : [name])]
      : this.active.filter((candidate) => candidate !== name);
  }

  registerNative(tool: ToolDefinition): void {
    this.definitions.set(tool.name, tool);
    if (!this.active.includes(tool.name)) this.active.push(tool.name);
  }

  removeNative(name: string): void {
    this.definitions.delete(name);
  }

  async fire(name: string, ...args: unknown[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.hooks.get(name) ?? []) {
      const result = await handler(...args);
      if (result !== undefined) results.push(result);
    }
    return results;
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new Error("Extension runtime not initialized");
  }
}

const previousEnvironment = new Map<string, string | undefined>();
const environmentNames = [
  "PI_REVIEW_GATE_CONFIG",
  "PI_REVIEW_GATE_DISABLED",
  "PI_REVIEW_GATE_RUNTIME_ROLE",
  CODEMODE_DEFAULT_ENV,
  EXECUTOR_TOOL_CATALOG_ENV,
  PI_SETTLEMENT_SECRET_ENV,
  PI_SETTLEMENT_PATH_ENV,
  PI_SETTLEMENT_SESSION_ENV,
  PI_SETTLEMENT_CHILD_ENV,
  SESSION_HOST_STARTUP_REQUEST_ENV,
  "PI_CODING_AGENT_DIR",
];

beforeEach(() => {
  previousEnvironment.clear();
  for (const name of environmentNames) previousEnvironment.set(name, process.env[name]);
  delete process.env.PI_REVIEW_GATE_DISABLED;
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete process.env[CODEMODE_DEFAULT_ENV];
  delete process.env[EXECUTOR_TOOL_CATALOG_ENV];
  delete process.env[PI_SETTLEMENT_SECRET_ENV];
  delete process.env[PI_SETTLEMENT_PATH_ENV];
  delete process.env[PI_SETTLEMENT_SESSION_ENV];
  delete process.env[PI_SETTLEMENT_CHILD_ENV];
  delete process.env[SESSION_HOST_STARTUP_REQUEST_ENV];
  delete process.env.PI_CODING_AGENT_DIR;
  startupRequestTest.clearProcessMetadata();
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_SPAWN_CAPABILITY_KEY];
});

afterEach(() => {
  reapAll();
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_SPAWN_CAPABILITY_KEY];
  startupRequestTest.clearProcessMetadata();
  for (const [name, value] of previousEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function writeConfig(cwd: string, config: Record<string, unknown> = {}): Promise<void> {
  const path = join(cwd, "review-gate.json");
  await writeFile(path, JSON.stringify({
    enabled: true,
    maxCorrectionCycles: 3,
    implementationGuidanceAfterCorrectionAttempts: 1,
    maxPatchBytes: 200_000,
    maxFileBytes: 1_048_576,
    maxSnapshotBytes: 52_428_800,
    retainBundles: "never",
    ...config,
  }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = path;
}

async function startSession(runtime: NativeToolRuntime): Promise<void> {
  runtime.start();
  await runtime.fire("session_start", { cwd: runtime.context.cwd }, runtime.context);
}

async function submitModelCall(
  runtime: NativeToolRuntime,
  name: string,
  id: string,
  input: Record<string, unknown>,
): Promise<{ block?: boolean; reason?: string } | undefined> {
  await runtime.fire("message_end", {
    message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: input }] },
  }, runtime.context);
  await runtime.fire("tool_execution_start", { toolCallId: id, toolName: name, args: input }, runtime.context);
  return blockResult(await runtime.fire("tool_call", { toolCallId: id, toolName: name, input }, runtime.context));
}

async function submitNestedCall(
  runtime: NativeToolRuntime,
  parentToolCallId: string,
  name: string,
  id: string,
  input: Record<string, unknown>,
): Promise<{ block?: boolean; reason?: string } | undefined> {
  await runtime.fire("tool_execution_start", {
    toolCallId: id,
    toolName: name,
    args: input,
    parentToolCallId,
  }, runtime.context);
  return blockResult(await runtime.fire("tool_call", {
    toolCallId: id,
    toolName: name,
    input,
    parentToolCallId,
  }, runtime.context));
}

function blockResult(results: unknown[]): { block?: boolean; reason?: string } | undefined {
  const result = results.find((candidate) => typeof candidate === "object" && candidate !== null && "block" in candidate);
  return result as { block?: boolean; reason?: string } | undefined;
}

function searchTool(runtime: NativeToolRuntime): NonNullable<ToolDefinition["execute"]> {
  const execute = runtime.definitions.get("tool_search")?.execute;
  assert.ok(execute, "tool_search must really be registered");
  return execute;
}

function loadFreshActivate(): typeof activate {
  // Pi re-instantiates extension factories after native session replacement.
  // Clear both modules while leaving globalThis intact, as a real Pi process
  // does when it reloads extension code.
  delete require.cache[require.resolve("../src/index")];
  return (require("../src/index") as { activate: typeof activate }).activate;
}

function nativeDefinitions(options: { codemode?: boolean; mcp?: boolean } = {}): ToolDefinition[] {
  return [
    { name: "read", description: "Read files." },
    { name: "WebSearch", description: "Search the web." },
    ...(options.codemode === false ? [] : [{
      name: "codemode",
      description: "Run code that calls tools.",
      exposure: "model-only", // Pi's root wrapper, not a script-callable MCP callee.
    }]),
    { name: "NativeDeferred", description: "Native deferred callee.", exposure: "deferred" },
    { name: "ModelOnly", description: "A model-only tool.", exposure: "model-only" },
    ...(options.mcp === false ? [] : [{
      name: "mcp__docs__lookup",
      description: "Search remote documentation.",
      exposure: "codemode",
      annotations: { readOnlyHint: true },
    }]),
  ];
}

test("wrapper codemode intent is consumed synchronously and composes primary direct/nested authorization", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-wrapper-"));
  try {
    // This warning suspends activate() at its first await, allowing the
    // one-shot marker's synchronous consumption to be observed by the caller.
    await writeConfig(cwd, {
      decider: { id: "unsupported", adapter: "unsupported", command: process.execPath },
    });
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read", "ModelOnly"]);
    process.env[CODEMODE_DEFAULT_ENV] = "1";
    const activation = activate(runtime.pi);
    assert.equal(process.env[CODEMODE_DEFAULT_ENV], undefined, "wrapper intent is erased before activate reaches its first await");
    await activation;
    await startSession(runtime);

    assert.ok(runtime.definitions.has("tool_search"), "the authorized loader was registered");
    assert.doesNotMatch(runtime.definitions.get("tool_search")?.description ?? "", /\bcodemode\b/,
      "a registered codemode wrapper preloads like other baseline tools");
    assert.equal(runtime.activeTools().includes("codemode"), true, "codemode is active without a search");
    assert.equal(runtime.activeTools().includes("NativeDeferred"), false);

    const codemodeSearch = await searchTool(runtime)("search-code", { query: "codemode" });
    assert.deepEqual((codemodeSearch.details as { alreadyActive: string[] }).alreadyActive, ["codemode"]);

    // Model-only tools may be loaded for model use, but are never script
    // callees. Deferred native exposure remains nested-callable while inactive.
    const modelOnlySearch = await searchTool(runtime)("load-model-only", { query: "ModelOnly" });
    assert.deepEqual((modelOnlySearch.details as { activated: string[] }).activated, ["ModelOnly"]);
    const parent = await submitModelCall(runtime, "codemode", "active-code", { code: "await tools.NativeDeferred({}); await tools.ModelOnly({})" });
    assert.equal(parent?.block, undefined, "the baseline codemode call is allowed");
    const deferredChild = await submitNestedCall(runtime, "active-code", "NativeDeferred", "active-code/1", {});
    assert.equal(deferredChild?.block, undefined, "registered deferred callees may run nested while inactive");
    assert.equal(runtime.activeTools().includes("NativeDeferred"), false, "nested native reachability never promotes a direct declaration");
    const modelOnlyChild = await submitNestedCall(runtime, "active-code", "ModelOnly", "active-code/2", {});
    assert.equal(modelOnlyChild?.block, true, "model-only exposure is never nested-callable");
    const afterRefusal = await submitNestedCall(runtime, "active-code", "NativeDeferred", "active-code/3", {});
    assert.equal(afterRefusal?.block, undefined, "#1194: a distinct refused call still separates identical calls");
    const consecutive = await submitNestedCall(runtime, "active-code", "NativeDeferred", "active-code/4", {});
    assert.match(consecutive?.reason ?? "", /^Duplicate NativeDeferred blocked/);

    // A nested call without an authorized parent is blocked.
    const orphan = await submitNestedCall(runtime, "never-authorized", "NativeDeferred", "orphan/1", {});
    assert.equal(orphan?.block, true, "an orphaned nested call cannot authorize itself");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("primary wrapper codemode intent survives module reload and a replaced session identity", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-replacement-"));
  const nextCwd = join(cwd, "replacement");
  try {
    await mkdir(nextCwd);
    await writeConfig(cwd);
    await writeConfig(nextCwd);
    const initial = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    process.env[CODEMODE_DEFAULT_ENV] = "1";
    await activate(initial.pi);
    assert.equal(process.env[CODEMODE_DEFAULT_ENV], undefined);
    await startSession(initial);
    assert.doesNotMatch(initial.definitions.get("tool_search")?.description ?? "", /\bcodemode\b/);
    assert.equal(initial.activeTools().includes("codemode"), true);

    await initial.fire("session_shutdown", initial.context);
    const replacement = new NativeToolRuntime(nextCwd, nativeDefinitions(), ["read"]);
    const reloadedActivate = loadFreshActivate();
    assert.equal(process.env[CODEMODE_DEFAULT_ENV], undefined, "the replacement inherits no environment marker");
    await reloadedActivate(replacement.pi);
    await startSession(replacement);

    assert.doesNotMatch(replacement.definitions.get("tool_search")?.description ?? "", /\bcodemode\b/);
    assert.equal(replacement.activeTools().includes("codemode"), true,
      "the replacement manager preloads the registered codemode wrapper without the marker");
    const result = await searchTool(replacement)("replacement-codemode", { query: "codemode" });
    assert.deepEqual((result.details as { alreadyActive: string[] }).alreadyActive, ["codemode"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#421 a manual primary activation preloads registered codemode from the live registry", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-manual-"));
  try {
    await writeConfig(cwd);
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    await activate(runtime.pi);
    await startSession(runtime);

    // No wrapper marker and no prior active declaration are needed.
    assert.doesNotMatch(runtime.definitions.get("tool_search")?.description ?? "", /\bcodemode\b/);
    assert.equal(runtime.activeTools().includes("codemode"), true);
    const result = await searchTool(runtime)("manual-codemode", { query: "codemode" });
    assert.deepEqual((result.details as { alreadyActive: string[] }).alreadyActive, ["codemode"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("SessionSpawn is reporter-capability-gated for top-level hosted children and absent from executors", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-session-spawn-registration-"));
  try {
    await writeConfig(cwd);
    const standalone = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    await activate(standalone.pi);
    await startSession(standalone);
    assert.equal(standalone.definitions.has("SessionSpawn"), false, "ordinary standalone Pi has no host capability");
    assert.equal(standalone.definitions.has("SessionHosts"), false, "ordinary standalone Pi has no inspection capability");

    const capability = { titleColumns: 32, spawn: async () => "started" as const };
    publishSessionHostSpawnCapability(capability);
    assert.equal(getSessionHostSpawnCapability(), capability);
    const hostedNativeTools = nativeDefinitions();
    const hosted = new NativeToolRuntime(cwd, hostedNativeTools, hostedNativeTools.map((tool) => tool.name));
    await activate(hosted.pi);
    await startSession(hosted);
    assert.equal(hosted.definitions.has("SessionSpawn"), true, "the reporter-published top-level capability registers the tool");
    assert.equal(hosted.definitions.has("SessionHosts"), false, "a capability without inspection never registers discovery");
    for (const name of ["SessionPeers", "SessionSend"]) {
      assert.equal(hosted.definitions.has(name), false, `${name}: a capability without messaging never registers it`);
    }
    revokeSessionHostSpawnCapability(capability);

    const inspecting = {
      titleColumns: 32,
      routing: true,
      spawn: async () => "started" as const,
      inspectHosts: async () => ({ outcome: "complete" as const, snapshot: { ownKinds: ["pi" as const], hosts: [] } }),
      messaging: {
        peers: async () => ({ outcome: "complete" as const, peers: [] }),
        send: async () => "accepted" as const,
      },
    };
    publishSessionHostSpawnCapability(inspecting);
    const inspectingNativeTools = nativeDefinitions();
    const inspectingHosted = new NativeToolRuntime(cwd, inspectingNativeTools, inspectingNativeTools.map((tool) => tool.name));
    await activate(inspectingHosted.pi);
    await startSession(inspectingHosted);
    assert.equal(inspectingHosted.definitions.has("SessionHosts"), true, "the actual inspection capability registers SessionHosts");
    assert.match(JSON.stringify(inspectingHosted.definitions.get("SessionSpawn")?.parameters), /Use SessionHosts for paired host ids/);
    for (const name of ["SessionPeers", "SessionSend"]) {
      assert.equal(inspectingHosted.definitions.has(name), true, `${name}: the host-supplied messaging client registers it`);
    }
    await inspectingHosted.fire("session_shutdown", inspectingHosted.context);

    const catalog = createExecutorToolCatalog(["read"], ["read"]);
    const settlement = createPiSettlementBootstrap(cwd, "session-spawn-executor-ceiling");
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(catalog);
    Object.assign(process.env, piSettlementEnvironment(settlement));
    const executor = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    await activate(executor.pi);
    await startSession(executor);
    assert.equal(executor.definitions.has("SessionSpawn"), false, "executor role ignores even a process-local capability");
    assert.equal(executor.activeTools().includes("SessionSpawn"), false);
    assert.equal(executor.definitions.has("SessionHosts"), false, "executor role ignores even a process-local inspection capability");
    assert.equal(executor.activeTools().includes("SessionHosts"), false);
    for (const name of ["SessionPeers", "SessionSend"]) {
      assert.equal(executor.definitions.has(name), false, `${name}: executor role ignores even a process-local messaging client`);
      assert.equal(executor.activeTools().includes(name), false, name);
    }
    await executor.fire("session_shutdown", executor.context);
    revokeSessionHostSpawnCapability(inspecting);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#1187: hosted Pi lists and sends under one live codemode with the direct call's result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-session-peer-nested-"));
  const sends: unknown[] = [];
  const listings: unknown[] = [];
  const peer = {
    hostId: `h_${"C".repeat(43)}`, sessionId: `s_${"D".repeat(43)}`,
    hostName: "Test host", sessionName: "Disposable", harness: "pi" as const,
    model: null, workspace: "/test", activity: "idle" as const, activeTasks: 0, activeShells: 0, available: true,
  };
  const capability = {
    titleColumns: 32,
    spawn: async () => "started" as const,
    messaging: {
      peers: async () => { listings.push(1); return { outcome: "complete" as const, peers: [peer] }; },
      send: async (input: unknown) => { sends.push(input); return "accepted" as const; },
    },
  };
  try {
    await writeConfig(cwd);
    publishSessionHostSpawnCapability(capability);
    const definitions = nativeDefinitions();
    const runtime = new NativeToolRuntime(cwd, definitions, definitions.map((tool) => tool.name));
    await activate(runtime.pi);
    await startSession(runtime);
    assert.equal(runtime.activeTools().includes("codemode"), true);
    const expected = { hostId: peer.hostId, sessionId: peer.sessionId, message: "nested-peer-canary" };
    for (const name of ["SessionSend", "SessionPeers"]) {
      await searchTool(runtime)(`load-${name}`, { query: name });
      assert.equal(runtime.activeTools().includes(name), true, `${name} is active`);
    }

    const parent = await submitModelCall(runtime, "codemode", "peer-code", {
      code: 'const { peers: [{ hostId, sessionId }] } = await tools.SessionPeers({}); return await tools.SessionSend({ hostId, sessionId, message: "nested-peer-canary" });',
    });
    assert.equal(parent?.block, undefined, parent?.reason);
    const nestedPeers = await submitNestedCall(runtime, "peer-code", "SessionPeers", "peer-code/1", {});
    assert.equal(nestedPeers?.block, undefined, nestedPeers?.reason);
    assert.equal(listings.length, 0, "admission alone lists nothing; the registered tool runs the listing");
    const peersExecute = runtime.definitions.get("SessionPeers")?.execute;
    assert.ok(peersExecute, "SessionPeers is really registered");
    const listed = await peersExecute("peer-code/1", {}) as { structuredContent: { peers: typeof peer[] } };
    assert.deepEqual(listed.structuredContent, { outcome: "complete", peers: [peer] });
    assert.equal(listings.length, 1);
    const { hostId, sessionId } = listed.structuredContent.peers[0]!;
    const send = { hostId, sessionId, message: expected.message };
    const nested = await submitNestedCall(runtime, "peer-code", "SessionSend", "peer-code/2", send);
    assert.equal(nested?.block, undefined, nested?.reason);
    const execute = runtime.definitions.get("SessionSend")?.execute;
    assert.ok(execute);
    const result = await execute("peer-code/2", send);
    assert.deepEqual((result as { structuredContent: unknown }).structuredContent, { result: "accepted" });
    assert.deepEqual(sends, [expected]);

    const invalid = { ...send, sessionId: "Disposable" };
    const bad = await submitNestedCall(runtime, "peer-code", "SessionSend", "peer-code/3", invalid);
    assert.equal(bad?.block, undefined, bad?.reason);
    await assert.rejects(async () => execute("peer-code/3", invalid), /SessionSend input is invalid/);
    assert.deepEqual(sends, [expected], "a label is not an address");

    const root = await submitModelCall(runtime, "SessionSend", "root-send", send);
    assert.equal(root?.block, undefined, root?.reason);
    assert.deepEqual(await execute("root-send", send), result);
    assert.deepEqual(sends, [expected, expected]);
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    revokeSessionHostSpawnCapability(capability);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#1044: only the top-level's own live codemode may list SessionPeers; other scripted parents, stale correlations, and executors stay refused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-session-peer-codemode-"));
  const listings: unknown[] = [];
  const sends: unknown[] = [];
  const peerPi = {
    hostId: `h_${"A".repeat(43)}`, sessionId: `s_${"A".repeat(43)}`,
    hostName: "Peer host", sessionName: "Peer session", harness: "pi" as const,
    model: "some-model", workspace: "/work/peer", activity: "busy" as const, activeTasks: 2, activeShells: null, available: true,
  };
  const peerClaude = {
    hostId: `h_${"B".repeat(43)}`, sessionId: `s_${"B".repeat(43)}`,
    hostName: "Other host", sessionName: "Other session", harness: "claude" as const,
    model: null, workspace: "/work/other", activity: "idle" as const, activeTasks: 0, activeShells: 0, available: false,
  };
  const capability = {
    titleColumns: 32,
    spawn: async () => "started" as const,
    messaging: {
      peers: async () => { listings.push(1); return { outcome: "complete" as const, peers: [peerPi, peerClaude] }; },
      send: async (input: unknown) => { sends.push(input); return "accepted" as const; },
    },
  };
  const refusedReason = /only be called directly by the top-level session/;
  try {
    await writeConfig(cwd);
    publishSessionHostSpawnCapability(capability);
    const definitions = nativeDefinitions();
    const runtime = new NativeToolRuntime(cwd, definitions, definitions.map((tool) => tool.name));
    await activate(runtime.pi);
    await startSession(runtime);
    await searchTool(runtime)("load-peers", { query: "SessionPeers" });
    await searchTool(runtime)("load-send", { query: "SessionSend" });
    assert.ok(runtime.activeTools().includes("SessionSend"));
    assert.equal(runtime.activeTools().includes("SessionPeers"), true, "SessionPeers is an authorized active tool");
    const peersExecute = runtime.definitions.get("SessionPeers")?.execute;
    assert.ok(peersExecute, "SessionPeers is really registered");

    // The reported path: the top-level model admits its own codemode call.
    const parent = await submitModelCall(runtime, "codemode", "own-code", { code: "return await tools.SessionPeers({});" });
    assert.equal(parent?.block, undefined, "the top-level codemode call is admitted");
    const nested = await submitNestedCall(runtime, "own-code", "SessionPeers", "own-code/1", {});
    assert.equal(nested?.block, undefined, `the own codemode's nested listing is admitted: ${nested?.reason}`);
    const listed = await peersExecute("own-code/1", {});
    assert.equal(listings.length, 1, "the admitted nested listing reached the host client once");
    // Pi exposes structuredContent directly to the script, not the tool envelope.
    const result = (listed as { structuredContent: { peers: Array<{ harness: string }> } }).structuredContent;
    assert.deepEqual(result, { outcome: "complete", peers: [peerPi, peerClaude] });
    const filtered = result.peers.filter((peer) => peer.harness === "pi");
    assert.deepEqual(filtered, [peerPi], "the codemode script filters the listed synthetic peers");
    assert.equal(listings.length, 1, "filtering the returned listing asks the host nothing more");

    // Other scripted parents stay refused: a nested wrapper admitted under the
    // same live codemode is NOT the top-level's own codemode call.
    const wrapper = await submitNestedCall(runtime, "own-code", "NativeDeferred", "own-code/2", {});
    assert.equal(wrapper?.block, undefined, "the nested wrapper callee itself is admitted");
    const grandchild = await submitNestedCall(runtime, "own-code/2", "SessionPeers", "own-code/2/1", {});
    assert.equal(grandchild?.block, true, "a wrapper's nested call is refused");
    assert.match(grandchild?.reason ?? "", refusedReason);

    const send = { hostId: peerPi.hostId, sessionId: peerPi.sessionId, message: "refused-canary" };
    const refusedSend = async (parentId: string) => {
      const decision = await submitNestedCall(runtime, parentId, "SessionSend", `${parentId}/5`, send);
      assert.equal(decision?.block, true, parentId);
      assert.match(decision?.reason ?? "", refusedReason);
      assert.doesNotMatch(decision?.reason ?? "", /canary/);
    };
    await refusedSend("own-code/2");
    await refusedSend("foreign-code");

    // A codemode parent that settled within its still-current batch is a
    // stale correlation.
    await runtime.fire("tool_result", { type: "tool_result", toolCallId: "own-code", toolName: "codemode", isError: false }, runtime.context);
    const stale = await submitNestedCall(runtime, "own-code", "SessionPeers", "own-code/4", {});
    assert.equal(stale?.block, true, "a nested call after the codemode parent settled is refused");
    assert.match(stale?.reason ?? "", refusedReason);
    await refusedSend("own-code");

    // A live, admitted NON-codemode root call is not a scripted parent either.
    const readRoot = await submitModelCall(runtime, "read", "root-read", { path: "notes.md" });
    assert.equal(readRoot?.block, undefined, "the direct read call is admitted");
    const underRead = await submitNestedCall(runtime, "root-read", "SessionPeers", "root-read/1", {});
    assert.equal(underRead?.block, true, "a nested call under a non-codemode parent is refused");
    assert.match(underRead?.reason ?? "", refusedReason);
    await refusedSend("root-read");

    // Unknown correlation is refused, whatever the caller claims.
    const orphan = await submitNestedCall(runtime, "never-authorized", "SessionPeers", "never-authorized/1", {});
    assert.equal(orphan?.block, true, "an orphaned nested call is refused");
    assert.match(orphan?.reason ?? "", refusedReason);

    const direct = await submitModelCall(runtime, "SessionPeers", "root-peers", {});
    assert.equal(direct?.block, undefined);
    assert.deepEqual(await peersExecute("root-peers", {}), listed, "direct and scripted listings match");
    assert.equal(listings.length, 2);

    // Live authorization still applies when SessionPeers is no longer active.
    const secondParent = await submitModelCall(runtime, "codemode", "own-code-2", { code: "await tools.SessionPeers({});" });
    assert.equal(secondParent?.block, undefined, "the second codemode call is admitted");
    runtime.setNativeActive("SessionPeers", false);
    assert.equal(runtime.activeTools().includes("SessionPeers"), false, "SessionPeers is no longer active");
    const unauthorized = await submitNestedCall(runtime, "own-code-2", "SessionPeers", "own-code-2/1", {});
    assert.equal(unauthorized?.block, true, "the own codemode cannot reach an inactive SessionPeers");
    assert.match(unauthorized?.reason ?? "", /live session authorization boundary/, "the refusal is the ordinary live authorization, not the peer rule");
    runtime.setNativeActive("SessionSend", false);
    const inactive = await submitNestedCall(runtime, "own-code-2", "SessionSend", "own-code-2/2", send);
    assert.equal(inactive?.block, true);
    assert.match(inactive?.reason ?? "", /live session authorization boundary/);

    assert.equal(listings.length, 2, "every refused caller listed nothing");
    assert.deepEqual(sends, [], "no refused caller sent anything");
    await runtime.fire("session_shutdown", runtime.context);

    // Delegation: an executor process never registers the tool and its frozen
    // ceiling refuses the nested call; the host client is never reached.
    const catalog = createExecutorToolCatalog(["read"], ["read"]);
    const settlement = createPiSettlementBootstrap(cwd, "peer-codemode-executor");
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(catalog);
    Object.assign(process.env, piSettlementEnvironment(settlement));
    const executor = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    await activate(executor.pi);
    await startSession(executor);
    assert.equal(executor.definitions.has("SessionPeers"), false, "executor role never registers SessionPeers");
    const executorNested = await submitNestedCall(executor, "exec-code", "SessionPeers", "exec-code/1", {});
    assert.equal(executorNested?.block, true, "the delegated executor's nested call is refused");
    assert.equal(executor.definitions.has("SessionSend"), false);
    assert.equal((await submitNestedCall(executor, "exec-code", "SessionSend", "exec-code/2", send))?.block, true);
    const executorRoot = await submitModelCall(executor, "SessionPeers", "exec-root", {});
    assert.equal(executorRoot?.block, true, "the delegated executor's direct call is refused too");
    assert.equal(listings.length, 2, "the executor never reached the host client");
    await executor.fire("session_shutdown", executor.context);
  } finally {
    revokeSessionHostSpawnCapability(capability);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#1020/#1187: hosted Pi audits direct and scripted SessionSend proposals before delivery", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-session-peer-protected-"));
  const sends: unknown[] = [];
  const capability = {
    titleColumns: 32,
    spawn: async () => "started" as const,
    messaging: {
      peers: async () => ({ outcome: "complete" as const, peers: [] }),
      send: async (input: unknown) => { sends.push(input); return "accepted" as const; },
    },
  };
  try {
    const auditLog = join(cwd, "send-proposals.jsonl");
    const script = [
      "let text = '';",
      "process.stdin.on('data', chunk => { text += chunk; });",
      "process.stdin.on('end', () => {",
      "  const { prompt } = JSON.parse(text);",
      "  const { proposedCall } = JSON.parse(prompt.split('\\n\\n').at(-1));",
      "  const args = JSON.parse(proposedCall.arguments);",
      `  if (proposedCall.tool === 'SessionSend') require('node:fs').appendFileSync(${JSON.stringify(auditLog)}, proposedCall.arguments + '\\n');`,
      "  process.stdout.write(JSON.stringify({decision: args.message === 'deny-this-send' ? 'FAIL' : 'PASS'}));",
      "});",
    ].join("\n");
    await writeConfig(cwd, {
      externalAgents: {
        "peer-auditor": { adapter: "generic-cli", command: process.execPath, review: { args: ["-e", script], timeoutMs: 15_000 } },
      },
      toolProtection: {
        level: "aligned",
        auditor: { source: "external", id: "peer-auditor" },
        scope: "all",
        timeoutMs: 15_000,
      },
    });
    publishSessionHostSpawnCapability(capability);
    const definitions = nativeDefinitions();
    const runtime = new NativeToolRuntime(cwd, definitions, definitions.map((tool) => tool.name));
    Object.assign(runtime.context, { getSystemPrompt: () => "Test peer messaging." });
    await activate(runtime.pi);
    await startSession(runtime);
    await searchTool(runtime)("load-send", { query: "SessionSend" });
    assert.equal(runtime.activeTools().includes("SessionSend"), true);
    const send = { hostId: `h_${"C".repeat(43)}`, sessionId: `s_${"D".repeat(43)}`, message: "protected-peer-canary" };
    const root = await submitModelCall(runtime, "SessionSend", "protected-send", send);
    assert.equal(root?.block, undefined, root?.reason);
    const execute = runtime.definitions.get("SessionSend")?.execute;
    assert.ok(execute);
    await execute("protected-send", send);
    assert.deepEqual(sends, [send]);

    const parent = await submitModelCall(runtime, "codemode", "protected-code", {
      code: "for (const proposal of proposals) await tools.SessionSend(proposal);",
    });
    assert.equal(parent?.block, undefined, parent?.reason);
    const approved = { ...send, message: "second-protected-peer-canary" };
    const allowed = await submitNestedCall(runtime, "protected-code", "SessionSend", "protected-code/1", approved);
    assert.equal(allowed?.block, undefined, allowed?.reason);
    await execute("protected-code/1", approved);
    const denied = { ...send, message: "deny-this-send" };
    const blocked = await submitNestedCall(runtime, "protected-code", "SessionSend", "protected-code/2", denied);
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /auditor denied this SessionSend/);
    const proposals = (await readFile(auditLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(proposals, [send, approved, denied]);
    assert.deepEqual(sends, [send, approved]);
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    revokeSessionHostSpawnCapability(capability);
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const role of ["primary", "executor"] as const) {
  test(`#1129: unavailable auditor stays blocked after ${role === "primary" ? "dismissal" : "worker denial without a prompt"}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-review-override-role-"));
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    let prompts = 0;
    try {
      await writeConfig(cwd, { toolProtection: {
        level: "aligned", auditor: { source: "external", id: "unavailable" }, allowOverrides: true,
      } });
      if (role === "executor") {
        process.env.PI_REVIEW_GATE_RUNTIME_ROLE = role;
        process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(createExecutorToolCatalog(["read"], ["read"]));
        Object.assign(process.env, piSettlementEnvironment(createPiSettlementBootstrap(cwd, "no-worker-overrides")));
      }
      Object.assign(runtime.context, { mode: "tui", getSystemPrompt: () => "Read the file." });
      Object.assign(runtime.context.ui, { custom: async () => { prompts++; } });
      await activate(runtime.pi);
      await startSession(runtime);
      const decision = await submitModelCall(runtime, "read", "read-once", { path: "file" });
      assert.equal(decision?.block, true);
      assert.match(decision?.reason ?? "", /Tool protection: .*unavailable/);
      assert.equal(prompts, role === "primary" ? 1 : 0);
    } finally {
      await runtime.fire("session_shutdown", runtime.context);
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const interruption of ["permission withdrawn", "execution ended"] as const) {
  test(`#1129: allow once cannot release a held call after ${interruption}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-review-held-read-"));
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    try {
      await writeConfig(cwd, { toolProtection: {
        level: "aligned", auditor: { source: "external", id: "unavailable" }, allowOverrides: true,
      } });
      Object.assign(runtime.context, { mode: "tui", getSystemPrompt: () => "Read the file." });
      type Modal = { handleInput(key: string): void };
      type Factory = (tui: unknown, theme: unknown, keys: unknown, done: (answer: unknown) => void) => Modal;
      let show!: (modal: Modal) => void;
      const shown = new Promise<Modal>(resolve => { show = resolve; });
      Object.assign(runtime.context.ui, {
        custom: (factory: Factory) => new Promise(resolve => {
          show(factory({ terminal: { rows: 30 }, requestRender() {} }, {}, {}, resolve));
        }),
      });
      await activate(runtime.pi);
      await startSession(runtime);
      const held = submitModelCall(runtime, "read", "held", { path: "file" });
      const modal = await shown;
      if (interruption === "permission withdrawn") runtime.setNativeActive("read", false);
      else await runtime.fire("tool_execution_end", { toolCallId: "held", toolName: "read" }, runtime.context);
      modal.handleInput("\x18");
      modal.handleInput("o");
      const result = await held;
      assert.equal(result?.block, true);
      assert.match(result?.reason ?? "", interruption === "permission withdrawn" ? /authorization boundary/ : /Tool protection/);
    } finally {
      await runtime.fire("session_shutdown", runtime.context);
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const timing of ["the script before audit", "the child during audit"] as const) {
  test(`#1129: ending ${timing} suppresses the child's prompt`, async t => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-review-ended-before-audit-"));
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read", "codemode"]);
    try {
      await writeConfig(cwd, { toolProtection: {
        level: "aligned", auditor: { source: "external", id: "unavailable" }, allowOverrides: true,
        scope: "selected", toolNames: ["read"],
      } });
      Object.assign(runtime.context, { mode: "tui", getSystemPrompt: () => "Read a file." });
      const prompt = t.mock.fn(async () => undefined);
      Object.assign(runtime.context.ui, { custom: prompt });
      await activate(runtime.pi);
      await startSession(runtime);
      assert.equal(await submitModelCall(runtime, "codemode", "script", { code: "return tools.read({path:'a'})" }), undefined);
      const { admitToolCall } = ToolProtectionCoordinator.prototype;
      const admission = t.mock.method(ToolProtectionCoordinator.prototype, "admitToolCall",
        async function(this: ToolProtectionCoordinator, ...args: Parameters<typeof admitToolCall>) {
          if (timing === "the script before audit") {
            await runtime.fire("tool_execution_end", { toolCallId: "script", toolName: "codemode" }, runtime.context);
            return admitToolCall.apply(this, args);
          }
          const result = admitToolCall.apply(this, args);
          await runtime.fire("tool_execution_end", { toolCallId: "script/1", toolName: "read", parentToolCallId: "script" }, runtime.context);
          return result;
        });
      const result = await submitNestedCall(runtime, "script", "read", "script/1", { path: "a" });
      assert.equal(admission.mock.callCount(), 1);
      assert.equal(result?.block, true);
      assert.equal(prompt.mock.callCount(), 0);
    } finally {
      await runtime.fire("session_shutdown", runtime.context);
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("#1129: ending a script retires its held descendants but not a live sibling script's denial", { timeout: 5000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-retire-script-"));
  const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read", "codemode"]);
  try {
    await writeConfig(cwd, { toolProtection: {
      level: "aligned", auditor: { source: "external", id: "unavailable" }, allowOverrides: true,
      scope: "selected", toolNames: ["read"],
    } });
    type Modal = { handleInput(key: string): void; render(width: number): string[] };
    type Factory = (tui: unknown, theme: unknown, keys: unknown, done: (answer: unknown) => void) => Modal;
    let show!: (modal: Modal) => void;
    const shown = new Promise<Modal>(resolve => { show = resolve; });
    let redraw!: () => void;
    const queued = new Promise<void>(resolve => { redraw = resolve; });
    Object.assign(runtime.context, { mode: "tui", getSystemPrompt: () => "Read two files." });
    Object.assign(runtime.context.ui, {
      custom: (factory: Factory) => new Promise(resolve => {
        show(factory({ terminal: { rows: 30 }, requestRender: redraw }, {}, {}, resolve));
      }),
    });
    await activate(runtime.pi);
    await startSession(runtime);
    const scripts = ["code", "other"].map(id => ({ type: "toolCall", id, name: "codemode", arguments: { code: `return tools.read({path:'${id}'})` } }));
    await runtime.fire("message_end", { message: { role: "assistant", content: scripts } }, runtime.context);
    for (const { id, name, arguments: input } of scripts) {
      await runtime.fire("tool_execution_start", { toolCallId: id, toolName: name, args: input }, runtime.context);
      assert.equal(blockResult(await runtime.fire("tool_call", { toolCallId: id, toolName: name, input }, runtime.context)), undefined);
    }
    const ended = submitNestedCall(runtime, "code", "read", "code/1", { path: "code" });
    const modal = await shown;
    const live = submitNestedCall(runtime, "other", "read", "other/1", { path: "other" });
    await queued;
    assert.match(modal.render(72).join("\n"), /1 of 2/);
    await runtime.fire("tool_execution_end", { toolCallId: "code", toolName: "codemode" }, runtime.context);
    assert.equal((await ended)?.block, true);
    assert.match(modal.render(72).join("\n"), /1 of 1[^]*other/);
    modal.handleInput("\x18");
    modal.handleInput("o");
    assert.equal(await live, undefined);
  } finally {
    await runtime.fire("session_shutdown", runtime.context);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#1129: a held codemode edit continues in place without replaying the backup", async t => {
  const agent = process.env.PI_REVIEW_GATE_INSTALLED_AGENT;
  if (!agent) return t.skip("requires the installed Pi runtime pin");
  const { executeCodemode } = require(join(agent, "dist/extensions/codemode/execute.js"));
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-held-edit-"));
  const definitions = [...nativeDefinitions(), { name: "edit" }, { name: "bash" }];
  const runtime = new NativeToolRuntime(cwd, definitions, definitions.map(tool => tool.name));
  try {
    const auditLog = join(cwd, "audit.log");
    const script = [
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      `  require('node:fs').appendFileSync(${JSON.stringify(auditLog)}, 'edit\\n');`,
      "  process.stdout.write(JSON.stringify({decision:'FAIL', reason:'Outside task scope.'}));",
      "});",
    ].join("\n");
    await writeConfig(cwd, {
      externalAgents: {
        auditor: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e", script] } },
      },
      toolProtection: {
        level: "aligned", auditor: { source: "external", id: "auditor" },
        scope: "selected", toolNames: ["edit"], allowOverrides: true,
      },
    });
    const operations: string[] = [];
    let prompts = 0;
    type Modal = { handleInput(key: string): void; render(width: number): string[] };
    type Factory = (tui: unknown, theme: unknown, keys: unknown, done: (answer: unknown) => void) => Modal;
    Object.assign(runtime.context, { mode: "tui", getSystemPrompt: () => "Back up, edit, then validate." });
    Object.assign(runtime.context.ui, {
      custom: (factory: Factory) => new Promise(resolve => {
        const modal = factory({ terminal: { rows: 30 }, requestRender() {} }, {}, {}, resolve);
        prompts++;
        assert.deepEqual(operations, ["backup"]);
        assert.match(modal.render(90).join("\n"), /Outside task scope/);
        modal.handleInput("\x18");
        modal.handleInput("o");
      }),
    });
    await activate(runtime.pi);
    await startSession(runtime);
    const scriptInput = {
      code: "await tools.bash({command:'backup'}); await tools.edit({path:'file',edits:[]}); return await tools.bash({command:'validate'});",
    };
    const parent = await submitModelCall(runtime, "codemode", "code", scriptInput);
    assert.equal(parent?.block, undefined, parent?.reason);
    // Run Pi's actual sandbox with inert tools behind the extension's hooks.
    const output = await executeCodemode("code", scriptInput, undefined, undefined, {
      tools: ["bash", "edit"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      sessionManager: { getBranch: () => [] },
      async executeTool(tool: string, input: Record<string, unknown>) {
        const id = `code/${operations.length + 1}`;
        const decision = await submitNestedCall(runtime, "code", tool, id, input);
        assert.equal(decision?.block, undefined, decision?.reason);
        operations.push(String(input.command ?? tool));
        await runtime.fire("tool_result", { toolCallId: id, toolName: tool, parentToolCallId: "code", input, isError: false }, runtime.context);
        return { toolCall: { id }, result: { content: [{ type: "text", text: "ok" }] }, isError: false };
      },
    });
    assert.match(JSON.stringify(output.content), /Script completed/);
    assert.deepEqual(operations, ["backup", "edit", "validate"]);
    assert.equal(prompts, 1);
    assert.equal(await readFile(auditLog, "utf8"), "edit\n");
    const result = await runtime.fire("tool_result", { toolCallId: "code", toolName: "codemode", isError: false }, runtime.context);
    assert.doesNotMatch(JSON.stringify(result), /Outside task scope|was not run/);
  } finally {
    await runtime.fire("session_shutdown", runtime.context);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the initial hosted request waits for review initialization and is recorded after dispatch", async () => {
  // The raw checkpoint store lives under the agent-data directory, so the
  // workspace and agent-data must be siblings: an agent-data inside the
  // capture workspace is a refused non-Git overlap configuration.
  const root = await mkdtemp(join(tmpdir(), "pi-review-session-spawn-startup-gate-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent-data");
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await writeConfig(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const title = "-- exact initial title --";
    const prompt = [
      "  BEGIN startup-gate long prompt",
      "@literal-request.md",
      "--offline is prompt text, not a Pi option.",
      "Multibyte 日本語 — quotes \"exact\" — \u{1F642}.",
      "MIDDLE".repeat(1_500),
      "END startup-gate long prompt  ",
      "",
    ].join("\n");
    assert.ok(Buffer.byteLength(prompt, "utf8") > 8192);
    const payloadRoot = join(root, "startup-payload");
    await mkdir(payloadRoot, { mode: 0o700 });
    await chmod(payloadRoot, 0o700);
    const staged = stageSessionHostStartupRequest(payloadRoot, { title, prompt });
    process.env[SESSION_HOST_STARTUP_REQUEST_ENV] = JSON.stringify(staged.descriptor);
    primeSessionHostStartupMetadata(true, payloadRoot);

    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    // The session file (and its persisted state sidecar) stay outside the
    // capture workspace so checkpoint enumeration never sees gate-owned state.
    const sessionFile = join(agentDir, "native-session.jsonl");
    Object.assign(runtime.context.sessionManager, {
      getSessionId: () => "startup-gate-session",
      getSessionFile: () => sessionFile,
      getCwd: () => cwd,
    });
    runtime.pi.appendEntry = () => undefined;
    const submitted: Array<{ title?: string; prompt: string; options?: { expandPromptTemplates?: boolean } }> = [];
    let extensionInput: Promise<unknown[]> | undefined;
    let immediateTurn: Promise<unknown[]> | undefined;
    runtime.pi.setSessionName = (name: string) => {
      submitted.push({ title: name, prompt: "", options: undefined });
    };
    runtime.pi.sendUserMessage = (message: string, options?: { expandPromptTemplates?: boolean }) => {
      assert.equal(runtime.activeTools().includes("tool_search"), true,
        "deferred-tool authorization is established before the initial turn is submitted");
      submitted.push({ prompt: message, options });
      // Pi reports this public API call as extension input; the gate's normal
      // input observer intentionally ignores it, so startup must record it itself.
      extensionInput = runtime.fire("input", { source: "extension", text: message }, runtime.context);
      // Model Pi's eager sendUserMessage semantics: the run may enter
      // before_agent_start before the surrounding session_start hook returns.
      immediateTurn = runtime.fire("before_agent_start", { systemPrompt: "" }, runtime.context);
    };

    let releaseInitialization!: () => void;
    let signalInitializationHeld!: () => void;
    const initialization = new Promise<void>((resolve) => { releaseInitialization = resolve; });
    const held = new Promise<void>((resolve) => { signalInitializationHeld = resolve; });
    await activate(runtime.pi, {
      sessionStartInitializationTestBarrier: async () => {
        signalInitializationHeld();
        await initialization;
      },
    });
    runtime.start();
    const starting = runtime.fire("session_start", { cwd }, runtime.context);
    await held;
    assert.deepEqual(submitted, [], "no title or user turn is dispatched while gate session setup is suspended");
    releaseInitialization();
    await starting;
    await extensionInput;
    await immediateTurn;

    assert.deepEqual(submitted, [
      { title, prompt: "", options: undefined },
      { prompt, options: { expandPromptTemplates: false } },
    ], "the supplied title and literal prompt are dispatched only after initialization");
    const persisted = JSON.parse(await readFile(`${sessionFile}.pi-review-gate-state.json`, "utf8")) as {
      state: { reviewWindow?: { requestHistory: Array<{ phase: string; text: string }> } };
    };
    assert.deepEqual(persisted.state.reviewWindow?.requestHistory, [
      { sequence: 1, phase: "initial", text: prompt },
    ], "the initial extension-sourced prompt is explicitly present in review request context");

    const armed = JSON.parse(await readFile(`${sessionFile}.pi-review-gate-state.json`, "utf8")) as {
      state: { reviewWindow?: { baseline?: { kind?: string } } };
    };
    assert.equal(armed.state.reviewWindow?.baseline?.kind, "checkpoint",
      "the initialized live-session checkpoint scope arms the actual first turn");
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing or tampered startup payload is reported truthfully and never dispatched", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-session-spawn-payload-failure-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent-data");
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await writeConfig(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const payloadRoot = join(root, "payloads");
    await mkdir(payloadRoot, { mode: 0o700 });
    await chmod(payloadRoot, 0o700);
    const missing = stageSessionHostStartupRequest(payloadRoot, { title: "Missing payload child", prompt: "Never staged." });
    await rm(join(payloadRoot, missing.descriptor.name));
    process.env[SESSION_HOST_STARTUP_REQUEST_ENV] = JSON.stringify(missing.descriptor);
    primeSessionHostStartupMetadata(true, payloadRoot);

    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    const notices: string[] = [];
    (runtime.context.ui as { notify?: (message: string) => void }).notify = (message) => { notices.push(message); };
    const submitted: string[] = [];
    runtime.pi.sendUserMessage = (message: string) => { submitted.push(message); };
    await activate(runtime.pi);
    await startSession(runtime);

    assert.deepEqual(submitted, [], "a missing verified payload is never replaced with inline content");
    assert.equal(process.env[SESSION_HOST_STARTUP_REQUEST_ENV], undefined, "the one-shot reference env is consumed");
    assert.match(notices.join("\n"),
      /initial prompt payload was unavailable or failed exact verification, so no prompt was sent/);
    assert.equal(notices.join("\n").includes(payloadRoot), false, "the notice never discloses the private path");
    assert.equal(notices.join("\n").includes("a".repeat(32)), false, "the notice never discloses the payload reference");
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a startup namespace replaced before consumption is rejected without dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-session-spawn-payload-replaced-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent-data");
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await writeConfig(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const payloadRoot = join(root, "payloads");
    await mkdir(payloadRoot, { mode: 0o700 });
    await chmod(payloadRoot, 0o700);
    const title = "Replaced startup namespace child";
    const prompt = "Exact startup prompt whose namespace is replaced before consumption.";
    const staged = stageSessionHostStartupRequest(payloadRoot, { title, prompt });
    const moved = join(root, "payloads-moved");
    await rename(payloadRoot, moved);
    await mkdir(payloadRoot, { mode: 0o700 });
    await chmod(payloadRoot, 0o700);
    const replacementPath = join(payloadRoot, staged.descriptor.name);
    await copyFile(join(moved, staged.descriptor.name), replacementPath);
    await chmod(replacementPath, 0o600);
    process.env[SESSION_HOST_STARTUP_REQUEST_ENV] = JSON.stringify(staged.descriptor);
    primeSessionHostStartupMetadata(true, payloadRoot);

    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    const notices: string[] = [];
    (runtime.context.ui as { notify?: (message: string) => void }).notify = (message) => { notices.push(message); };
    const submitted: string[] = [];
    runtime.pi.sendUserMessage = (message: string) => { submitted.push(message); };
    await activate(runtime.pi);
    await startSession(runtime);

    assert.deepEqual(submitted, [], "a replaced startup namespace is never consumed or dispatched");
    assert.match(notices.join("\n"), /failed exact verification, so no prompt was sent/);
    assert.equal(notices.join("\n").includes(prompt), false, "the notice never echoes prompt text");
    assert.ok(await readFile(replacementPath), "the replacement entry is preserved");
    assert.ok(await readFile(join(moved, staged.descriptor.name)), "the original payload is preserved");
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rejected initial sendUserMessage dispatch is reported as unconfirmed, not successful", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-session-spawn-dispatch-failure-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent-data");
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await writeConfig(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const payloadRoot = join(root, "payloads");
    await mkdir(payloadRoot, { mode: 0o700 });
    await chmod(payloadRoot, 0o700);
    const title = "Dispatch failure child";
    const prompt = "Exact prompt whose dispatch fails after verified payload delivery.";
    const staged = stageSessionHostStartupRequest(payloadRoot, { title, prompt });
    process.env[SESSION_HOST_STARTUP_REQUEST_ENV] = JSON.stringify(staged.descriptor);
    primeSessionHostStartupMetadata(true, payloadRoot);

    const runtime = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    const notices: string[] = [];
    (runtime.context.ui as { notify?: (message: string) => void }).notify = (message) => { notices.push(message); };
    const names: string[] = [];
    runtime.pi.setSessionName = (name: string) => { names.push(name); };
    runtime.pi.sendUserMessage = async () => { throw new Error("synthetic dispatch rejection"); };
    await activate(runtime.pi);
    await startSession(runtime);

    assert.deepEqual(names, [title], "the native title is still applied after exact payload verification");
    assert.match(notices.join("\n"), /could not be dispatched to Pi; delivery is unconfirmed/);
    assert.equal(notices.join("\n").includes(prompt), false, "the bounded notice never echoes the prompt");
    await runtime.fire("session_shutdown", runtime.context);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("executor activation consumes the launcher codemode marker and keeps its fixed catalog", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-executor-default-"));
  const primaryCwd = join(cwd, "primary");
  try {
    await mkdir(primaryCwd);
    await writeConfig(cwd);
    await writeConfig(primaryCwd);
    const catalog = createExecutorToolCatalog(["read"], ["read"]);
    const settlement = createPiSettlementBootstrap(cwd, "executor-no-primary-default");
    const executor = new NativeToolRuntime(cwd, nativeDefinitions(), ["read"]);
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(catalog);
    Object.assign(process.env, piSettlementEnvironment(settlement));
    process.env[CODEMODE_DEFAULT_ENV] = "1";
    await activate(executor.pi);
    assert.equal(process.env[CODEMODE_DEFAULT_ENV], undefined);
    assert.equal(process.env[EXECUTOR_TOOL_CATALOG_ENV], JSON.stringify(catalog));
    await startSession(executor);
    assert.equal(executor.activeTools().includes("codemode"), false,
      "executor authority remains its fixed catalog despite the primary marker");
    await executor.fire("session_shutdown", executor.context);

    delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
    delete process.env[EXECUTOR_TOOL_CATALOG_ENV];
    const primary = new NativeToolRuntime(primaryCwd, nativeDefinitions(), ["read"]);
    await activate(primary.pi);
    await startSession(primary);
    // #421: the primary's codemode admission follows its own live registry,
    // never a marker (consumed or not).
    assert.doesNotMatch(primary.definitions.get("tool_search")?.description ?? "", /\bcodemode\b/);
    assert.equal(primary.activeTools().includes("codemode"), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("primary lifecycle reconciliation preserves the live loader gate and adopts only current host authority", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-lifecycle-"));
  try {
    await writeConfig(cwd);
    const runtime = new NativeToolRuntime(cwd, nativeDefinitions({ codemode: false, mcp: false }), ["read"]);
    await activate(runtime.pi);
    await startSession(runtime);

    for (const event of ["turn_start", "session_tree", "mcp_servers_change"]) {
      assert.ok(runtime.hooks.has(event), `${event} is a registered public reconciliation boundary`);
    }
    assert.equal(runtime.hooks.has("tools_changed"), false, "no synthetic tools_changed event is used");

    // A call-time authorization query must not reapply the desired set before
    // checking whether tool_search is still selected.
    runtime.setNativeActive("tool_search", false);
    const deselectedLoader = await submitModelCall(runtime, "tool_search", "deselected-loader", { query: "read" });
    assert.equal(deselectedLoader?.block, true, "a deselected loader is rejected");
    assert.equal(runtime.activeTools().includes("tool_search"), false, "denial does not resurrect the loader");

    runtime.setNativeActive("tool_search", true);
    runtime.registerNative({ name: "LateNativeTool", description: "Registered after startup." });
    await runtime.fire("mcp_servers_change", runtime.context);
    assert.equal(runtime.activeTools().includes("LateNativeTool"), false,
      "the host's late auto-activation is not adopted as a direct declaration");
    assert.ok(runtime.definitions.get("tool_search")?.description?.includes("LateNativeTool"),
      "a permitted late top-level registry name joins host discovery");
    const lateSearch = await searchTool(runtime)("load-late", { query: "LateNativeTool" });
    assert.deepEqual((lateSearch.details as { activated: string[] }).activated, ["LateNativeTool"]);
    assert.equal((await submitModelCall(runtime, "LateNativeTool", "late-call", {}))?.block, undefined);

    runtime.removeNative("LateNativeTool");
    const withdrawn = await submitModelCall(runtime, "LateNativeTool", "withdrawn-call", {});
    assert.equal(withdrawn?.block, true, "registry withdrawal denies immediately at call time");
    await runtime.fire("turn_start", runtime.context);
    assert.equal(runtime.activeTools().includes("LateNativeTool"), false,
      "turn boundary removes a withdrawn managed selection");

    runtime.registerNative({ name: "LateHiddenTool", description: "Becomes hidden after startup." });
    await runtime.fire("mcp_servers_change", runtime.context);
    const hidden = runtime.definitions.get("LateHiddenTool");
    assert.ok(hidden);
    hidden.exposure = "hidden";
    assert.equal((await submitModelCall(runtime, "LateHiddenTool", "hidden-call", {}))?.block, true,
      "a newly hidden registry entry is denied immediately");
    await runtime.fire("turn_start", runtime.context);
    assert.equal(runtime.activeTools().includes("LateHiddenTool"), false);

    runtime.registerNative({ name: "TreeLateTool", description: "Registered before branch navigation." });
    await runtime.fire("session_tree", runtime.context);
    assert.equal(runtime.activeTools().includes("TreeLateTool"), false,
      "session-tree reconciliation strips a late direct auto-activation");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("plan/research rejects codemode and annotated MCP tools with deferred tools on or off", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-research-"));
  try {
    for (const deferredPiTools of [true, false]) {
      const runDir = join(cwd, String(deferredPiTools));
      await mkdir(runDir);
      await writeConfig(runDir, {
        operatingMode: "plan-research",
        execution: { deferredPiTools },
      });
      const runtime = new NativeToolRuntime(runDir, nativeDefinitions(), ["read", "mcp__docs__lookup"]);
      process.env[CODEMODE_DEFAULT_ENV] = "1";
      await activate(runtime.pi);
      await startSession(runtime);

      assert.equal(runtime.activeTools().includes("codemode"), false);
      assert.equal(runtime.activeTools().includes("mcp__docs__lookup"), false,
        "read-only annotations do not create a research MCP exception");
      assert.equal((await submitModelCall(runtime, "codemode", `research-code-${deferredPiTools}`, { code: "" }))?.block, true);
      assert.equal((await submitModelCall(runtime, "mcp__docs__lookup", `research-mcp-${deferredPiTools}`, {}))?.block, true);
      const description = runtime.definitions.get("tool_search")?.description ?? "";
      assert.doesNotMatch(description, /codemode|mcp__docs__lookup/);
      await runtime.fire("session_shutdown", runtime.context);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("explicit native registry exclusion and frozen research-worker catalogs cannot be widened by wrapper intent", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-native-tools-ceiling-"));
  try {
    const topDir = join(cwd, "top");
    await mkdir(topDir);
    await writeConfig(topDir);
    const restricted = new NativeToolRuntime(topDir, nativeDefinitions({ codemode: false, mcp: false }), ["read"]);
    process.env[CODEMODE_DEFAULT_ENV] = "1";
    await activate(restricted.pi);
    await startSession(restricted);
    assert.equal(restricted.definitions.has("codemode"), false, "the extension never registers excluded native codemode");
    assert.equal(restricted.activeTools().includes("codemode"), false);
    assert.doesNotMatch(restricted.definitions.get("tool_search")?.description ?? "", /codemode/);
    assert.equal((await submitModelCall(restricted, "codemode", "excluded-code", { code: "" }))?.block, true);

    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    for (const deferredPiTools of [true, false]) {
      const workerDir = join(cwd, `worker-${deferredPiTools}`);
      await mkdir(workerDir);
      await writeConfig(workerDir, { execution: { deferredPiTools } });
      const worker = new NativeToolRuntime(workerDir, nativeDefinitions(), ["read", "WebSearch"]);
      const researchCandidates = ["read", "WebSearch", "codemode", "mcp__docs__lookup"];
      const researchTools = researchCandidates.filter((name) => RESEARCH_ALLOWED_TOOLS.has(name));
      const initialActiveTools = deferredPiTools ? ["read"] : researchTools;
      const catalog = createExecutorToolCatalog(researchTools, initialActiveTools);
      process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(catalog);
      process.env[CODEMODE_DEFAULT_ENV] = "1";
      const settlement = createPiSettlementBootstrap(workerDir, `research-worker-${deferredPiTools}`);
      Object.assign(process.env, piSettlementEnvironment(settlement));
      await activate(worker.pi);
      assert.equal(process.env[CODEMODE_DEFAULT_ENV], undefined);
      await startSession(worker);
      assert.equal(process.env[EXECUTOR_TOOL_CATALOG_ENV], undefined);
      assert.deepEqual(worker.activeTools(), deferredPiTools
        ? ["read", "tool_search"]
        : ["read", "WebSearch", "tool_search"]);
      worker.registerNative({ name: "LateWorkerTool", description: "Outside the captured worker ceiling." });
      await worker.fire("mcp_servers_change", worker.context);
      assert.equal(worker.activeTools().includes("LateWorkerTool"), false,
        "late registry additions never widen the frozen worker catalog");
      assert.doesNotMatch(worker.definitions.get("tool_search")?.description ?? "", /LateWorkerTool/);
      const lateBlock = await submitModelCall(worker, "LateWorkerTool", `worker-late-${deferredPiTools}`, {});
      assert.equal(lateBlock?.block, true);
      assert.match(lateBlock?.reason ?? "", /captured tool permissions/,
        "a name outside the frozen captured ceiling gets the precise reason");
      assert.doesNotMatch(lateBlock?.reason ?? "", /Top-level tools|settings deny|executor deny/i);
      if (deferredPiTools) {
        // WebSearch is inside the frozen ceiling but left inactive: the refusal
        // must keep the generic live-boundary reason and must never claim the
        // captured catalog omits it.
        const inactiveBlock = await submitModelCall(worker, "WebSearch", `worker-inactive-${deferredPiTools}`, {});
        assert.equal(inactiveBlock?.block, true);
        assert.match(inactiveBlock?.reason ?? "", /live tool-call boundary/,
          "an in-catalog inactive tool keeps the generic live-boundary reason");
        assert.doesNotMatch(inactiveBlock?.reason ?? "", /captured tool permissions/,
          "an in-catalog inactive tool is never described as a catalog omission");
      }
      assert.equal((await submitModelCall(worker, "codemode", `worker-code-${deferredPiTools}`, { code: "" }))?.block, true);
      assert.equal((await submitModelCall(worker, "mcp__docs__lookup", `worker-mcp-${deferredPiTools}`, {}))?.block, true,
        "the fixed research-worker ceiling is not widened by MCP annotations or wrapper intent");
      await worker.fire("session_shutdown", worker.context);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
