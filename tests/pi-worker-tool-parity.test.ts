/**
 * #1208: the same Pi worker, launched from Pi, hosted Claude Code, and hosted
 * Codex under equivalent settings and trust, gets the same dynamic tools.
 *
 * EVIDENCE SCOPE: worker catalogs come from the real admission path of each
 * parent — a Pi parent's from the authority the gate derives from a real Pi
 * session's registry, a hosted parent's from the production native owner with
 * the installed Pi SDK. Each catalog then launches a real `pi --mode rpc`
 * worker in the gate's executor role with a synthetic stdio MCP server, a
 * synthetic third-party extension loaded from user settings, and a scripted
 * in-process model. No provider, network, credential, user configuration, or
 * native Claude/Codex client is used.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { DeferredToolManager } from "../src/deferred-tools";
import type { ExecutionToolManager } from "../src/execution/tool";
import type { ExecutorToolCatalog } from "../src/execution/tool-catalog";
import type { NativeMcpLaneContext, NativeMcpLaneRunScope } from "../src/session-host/instances";
import { createNativeManagedConversationOwner } from "../src/session-host/native-managed-conversation-owner";
import { skipOrFail } from "./bridge-fakes";
import { managedToolFixture, queuedTask } from "./managed-tool-fixtures";
import {
  createNativeMcpFixture,
  DEFAULT_SERVER_NAME,
  describeFixturePrerequisites,
  mcpToolName,
  resolvePiHost,
  type FixtureEvent,
  type NativeMcpFixture,
  type NativeMcpFixtureOptions,
  type ProbeDump,
} from "./pi-native-mcp-fixture";

const PARENTS = ["pi", "claude", "codex"] as const;
type Parent = typeof PARENTS[number];
const MCP_TOOL = mcpToolName(DEFAULT_SERVER_NAME, "counter");
const MCP_OTHER_TOOL = mcpToolName(DEFAULT_SERVER_NAME, "echo");
const EXTENSION_TOOL = "prg_third_party_asset";
const OTHER_EXTENSION_TOOL = "prg_third_party_other";
const EXTENSION = resolve(process.cwd(), "tests/fixtures/third-party-tool-extension.cjs");
const TITLE = "create a 3D asset";

interface Policy { executorDeny: string[]; deferredPiTools: boolean }
const savedSettings = ({ executorDeny, deferredPiTools }: Policy) => ({
  enabled: true,
  executorTimeoutMs: 120_000,
  review: { activeReviewers: [], primaryEnabled: false, subtaskEnabled: false },
  tools: { topLevelDeny: [], executorDeny },
  externalAgents: {
    unstarted: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "setTimeout(() => {}, 120_000)"] } },
  },
  execution: {
    deferredPiTools,
    workerResources: { default: { selection: { source: "external", id: "unstarted" }, maxConcurrent: 1 } },
    routes: { execute: [{ resourceId: "default" }], research: [] },
  },
});

function admittedCatalog(manager: ExecutionToolManager): ExecutorToolCatalog {
  const { groups } = (manager as unknown as { controller: { groups: Map<string, { tasks: { definition: { executorToolCatalog?: ExecutorToolCatalog } }[] }> } }).controller;
  const catalog = [...groups.values()][0]?.tasks[0]?.definition.executorToolCatalog;
  assert.ok(catalog, "the admitted task carries its worker catalog");
  return structuredClone(catalog);
}

/** Pi parent: the gate's own authority over what the real Pi session registered, through Pi admission. */
async function piCatalog(t: TestContext, parent: ProbeDump, policy: Policy): Promise<ExecutorToolCatalog> {
  const registry = (parent.allTools ?? []).map((tool) => ({ ...tool, parameters: { type: "object", properties: {} } }));
  let active = [...parent.activeTools ?? []];
  const authority = new DeferredToolManager({
    registerTool: () => undefined,
    getActiveTools: () => active,
    getAllTools: () => registry,
    setActiveTools: (names: string[]) => { active = names; },
  } as never);
  assert.ok(authority.sessionStart({}));
  const fixture = await managedToolFixture({ authorizedTools: () => authority.authorizedToolNames() });
  t.after(() => fixture.dispose());
  const { config } = (fixture.manager as unknown as { input: { config: Record<string, any> } }).input;
  config.tools = { topLevelDeny: [], executorDeny: policy.executorDeny };
  config.execution.deferredPiTools = policy.deferredPiTools;
  const params = { tasks: [queuedTask(TITLE)] };
  fixture.admission.admit("start", "SubtasksStart", params);
  const started = await fixture.shared("start").invoke({ toolCallId: "start" });
  assert.equal(started.isError, false, JSON.stringify(started));
  return admittedCatalog(fixture.manager);
}

/** Hosted parent: the production native owner, saved settings, and installed Pi SDK. */
async function hostedCatalog(t: TestContext, backend: "claude" | "codex", policy: Policy): Promise<ExecutorToolCatalog> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "prg-worker-tool-parity-"));
  const [stateRoot, workspace, agentDir] = ["state", "workspace", "agent"].map((name) => join(root, name)) as [string, string, string];
  mkdirSync(stateRoot, { mode: 0o700 });
  mkdirSync(workspace);
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "review-gate.json"), JSON.stringify(savedSettings(policy)));
  let manager: ExecutionToolManager | undefined;
  t.after(async () => {
    const roots = new Set<string>();
    const collect = () => {
      const associations = manager?.associations();
      for (const path of [...associations?.groupRoots ?? [], ...associations?.waveRoots ?? []]) roots.add(path);
    };
    collect();
    await manager?.shutdown();
    collect();
    await manager?.detach();
    for (const path of roots) await rm(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const host = resolvePiHost();
  const signal = new AbortController().signal;
  const run: NativeMcpLaneRunScope = Object.freeze({ signal, isCurrent: () => true });
  const identity = Object.freeze({ rowId: "row-a", backend, workspace, conversationId: "0f8fad5b-d9cb-469f-a165-70867728950e" });
  const owner = createNativeManagedConversationOwner({
    run, identity, stateRoot,
    settings: { env: {}, agentDir },
    pi: { executable: host.cliEntry, version: host.version, launchArgs: [] },
    scopedModels: [],
  });
  const prepared = await owner.prepare();
  assert.equal(prepared.status, "ready", JSON.stringify(prepared));
  manager = (prepared as { manager: ExecutionToolManager }).manager;
  const context: NativeMcpLaneContext = Object.freeze({ ...identity, signal, isCurrent: () => true, run });
  const started = await owner.delegate.callTool(context, { name: "SubtasksStart", arguments: { tasks: [queuedTask(TITLE)] } });
  assert.equal(started?.isError, false, JSON.stringify(started));
  return admittedCatalog(manager);
}

async function startPi(t: TestContext, options: NativeMcpFixtureOptions, policy: Policy): Promise<NativeMcpFixture> {
  const fixture = createNativeMcpFixture({
    ...options,
    candidateEntry: resolve(process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY!),
    gateConfig: savedSettings(policy),
    // The user's own Pi settings load the extension; no launch passes it.
    agentSettings: { extensions: [EXTENSION] },
    timeouts: { requestMs: 30_000, connectMs: 30_000, turnMs: 60_000, dumpMs: 10_000 },
  });
  t.after(async () => { if (fixture.paths?.scratch) await fixture.dispose(); });
  await fixture.start();
  return fixture;
}

function available(t: TestContext): boolean {
  const entry = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY;
  if (!entry) {
    skipOrFail(t, "worker tool parity requires PI_REVIEW_GATE_CANDIDATE_ENTRY pointing to the freshly compiled candidate src/index.js");
    return false;
  }
  assert.notEqual(resolve(entry), resolve(process.cwd(), "dist/src/index.js"), "never exercise the checkout's live dist/");
  const prerequisites = describeFixturePrerequisites({ candidateEntry: resolve(entry) });
  if (!prerequisites.ok) skipOrFail(t, `worker tool parity prerequisites unavailable: ${prerequisites.problems.join("; ")}`);
  return prerequisites.ok;
}

/** One worker per parent, launched from that parent's own admitted catalog. */
async function launchWorkers(t: TestContext, policy: Policy): Promise<Map<Parent, NativeMcpFixture>> {
  const parentSession = await startPi(t, {}, policy);
  const parentRegistry = await parentSession.waitForRegisteredTools([MCP_TOOL, EXTENSION_TOOL]);
  await parentSession.dispose();
  const catalogs = await Promise.all(PARENTS.map((parent) => parent === "pi" ? piCatalog(t, parentRegistry, policy) : hostedCatalog(t, parent, policy)));
  assert.deepEqual(catalogs[1], catalogs[2], "Claude Code and Codex admit one identical catalog");
  const workers = await Promise.all(catalogs.map((executorToolCatalog) => startPi(t, { executorToolCatalog }, policy)));
  return new Map(PARENTS.map((parent, index) => [parent, workers[index]!]));
}

const records = (value: unknown): FixtureEvent[] => typeof value !== "object" || value === null
  ? []
  : [...(typeof (value as FixtureEvent).type === "string" ? [value as FixtureEvent] : []), ...Object.values(value).flatMap(records)];

/** Search for, then call, each tool; report what the real worker did with it. */
async function exercise(worker: NativeMcpFixture, search: boolean): Promise<Record<string, unknown>> {
  await worker.waitForServerLog((event) => event.event === "tools_list");
  const names = [EXTENSION_TOOL, OTHER_EXTENSION_TOOL, MCP_TOOL];
  await worker.setTurnScript([
    ...(search ? names.map((query) => ({ toolCalls: [{ toolName: "tool_search", arguments: { query } }] })) : []),
    ...names.map((toolName) => ({ toolCalls: [{ toolName, arguments: toolName === MCP_TOOL ? { label: "parity" } : {} }] })),
    { text: "settled" },
  ]);
  await worker.promptTurn("Use the asset tools.");
  const ends = records(worker.sessionEvents).filter((event) => event.type === "tool_execution_end");
  const succeeded = (name: string) => {
    const end = ends.find((event) => event.toolName === name);
    assert.ok(end, `${name} reported no result`);
    return end.isError !== true;
  };
  return {
    extension: succeeded(EXTENSION_TOOL),
    otherExtension: succeeded(OTHER_EXTENSION_TOOL),
    mcp: succeeded(MCP_TOOL),
    serverCalls: await worker.readCounter(),
  };
}

/** Call each MCP tool only from a codemode script, the channel Pi checks separately from direct calls. */
async function exerciseNested(worker: NativeMcpFixture): Promise<Record<string, boolean>> {
  const since = worker.sessionEvents.length;
  await worker.setTurnScript([
    ...[MCP_TOOL, MCP_OTHER_TOOL].map((name) => ({ codemode: `return await tools.${name}(${name === MCP_TOOL ? '{ label: "nested" }' : '{ message: "nested" }'})` })),
    { text: "settled" },
  ]);
  await worker.promptTurn("Use the asset tools from a script.");
  const ends = records(worker.sessionEvents.slice(since)).filter((event) => event.type === "tool_execution_end" && event.toolName === "codemode" && event.parentToolCallId == null);
  const byCall = [...new Map(ends.map((event) => [event.toolCallId, event.isError !== true])).values()];
  assert.equal(byCall.length, 2, JSON.stringify(ends));
  return { counter: byCall[0]!, echo: byCall[1]! };
}

const NONE: Policy = { executorDeny: [], deferredPiTools: true };
for (const [label, policy, expected] of [
  ["eligible MCP and extension tools reach the worker from every parent", NONE, { extension: true, otherExtension: true, mcp: true, serverCalls: 1 }],
  ["a denied MCP tool is excluded from every parent's worker", { ...NONE, executorDeny: [MCP_TOOL] }, { extension: true, otherExtension: true, mcp: false, serverCalls: 0 }],
  ["a denied extension tool is excluded from every parent's worker", { ...NONE, executorDeny: [EXTENSION_TOOL] }, { extension: false, otherExtension: true, mcp: true, serverCalls: 1 }],
] as const) {
  test(`#1208 ${label}`, { timeout: 240_000 }, async (t) => {
    if (!available(t)) return;
    const workers = await launchWorkers(t, policy as Policy);
    const observed = await Promise.all([...workers].map(async ([parent, worker]) => [parent, await exercise(worker, true)] as const));
    for (const [parent, result] of observed) assert.deepEqual(result, expected, parent);
    const loadouts = await Promise.all([...workers.values()].map(async (worker) => {
      const dump = await worker.probeDump();
      const first = worker.readProbeJournal().find((entry) => entry.event === "model_request");
      return { registered: dump.allTools?.map((tool) => tool.name).sort(), firstRequest: [...first?.requestToolNames as string[]].sort() };
    }));
    // Whole-worker parity, not just the named tools: same first declarations for every parent.
    for (const loadout of loadouts.slice(1)) assert.deepEqual(loadout.firstRequest, loadouts[0]!.firstRequest);
    for (const denied of policy.executorDeny) {
      for (const loadout of loadouts.slice(1)) assert.ok(!loadout.registered?.includes(denied), `${denied} is not even registered`);
    }
    // Nested calls, then the same session in a fresh worker process (a continued task).
    const nested = { counter: expected.mcp, echo: true };
    await Promise.all([...workers].map(async ([parent, worker]) => {
      assert.deepEqual(await exerciseNested(worker), nested, `${parent} nested`);
      const before = await worker.readCounter();
      await worker.respawn();
      await worker.waitForRegisteredTools([MCP_OTHER_TOOL]);
      assert.deepEqual(await exerciseNested(worker), nested, `${parent} continued`);
      assert.equal(await worker.readCounter() - before, expected.mcp ? 1 : 0, `${parent}: a denied call never reaches the server`);
    }));
  });
}

test("#1208 deferred tools off: every parent's worker starts with the extension tools active", { timeout: 240_000 }, async (t) => {
  if (!available(t)) return;
  const policy: Policy = { executorDeny: [EXTENSION_TOOL], deferredPiTools: false };
  for (const [parent, worker] of await launchWorkers(t, policy)) {
    const { activeTools } = await worker.waitForRegisteredTools([MCP_TOOL]);
    assert.ok(activeTools?.includes(OTHER_EXTENSION_TOOL), parent);
    assert.ok(!activeTools?.includes(EXTENSION_TOOL), parent);
  }
});
