/**
 * #1208: the launch tool rule as a durable worker contract — the shared
 * decision, the native Pi arguments built from it, durable round trips, and the
 * worker boundary that resolves it against its own live registry. The registry
 * is a fake Pi host; tests/pi-worker-tool-parity.test.ts drives real Pi.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DeferredToolManager } from "../src/deferred-tools";
import {
  assignExecutorToolCatalog,
  createExecutorToolCatalog,
  createPiWorkerToolCatalog,
  executorToolCatalogsEqual,
  normalizeExecutorToolCatalog,
  piWorkerToolArgs,
  type ExecutorLaunchToolRule,
  type ExecutorToolCatalogCarrier,
} from "../src/execution/tool-catalog";

const RULE: ExecutorLaunchToolRule = { withheld: ["GitRead", "denied_ext", "mcp__a__denied"], ordinary: "any", mcp: "any", initialActive: ["codemode"] };
const catalogWith = (rule: ExecutorLaunchToolRule = RULE, initial: string[] = ["read"]) => createExecutorToolCatalog(["read", "bash"], initial, rule);

test("native arguments: no rule keeps the exact allowlist; a rule opens Pi's registry and excludes what it withholds", () => {
  assert.deepEqual(piWorkerToolArgs(createExecutorToolCatalog(["read", "bash"])), ["--tools", "read,bash,tool_search"]);
  assert.deepEqual(piWorkerToolArgs(catalogWith()), [
    "--tools", "read,bash,tool_search,*,mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
    "--exclude-tools", "GitRead,denied_ext,mcp__a__denied",
  ]);
  assert.deepEqual(piWorkerToolArgs(catalogWith({ ...RULE, ordinary: ["my_ext", "denied_ext"], mcp: ["mcp__a__one"] })), [
    "--tools", "read,bash,tool_search,my_ext,mcp__a__one",
    "--exclude-tools", "GitRead,denied_ext,mcp__a__denied",
  ]);
  const noMcp = piWorkerToolArgs(catalogWith({ ...RULE, withheld: [], mcp: [] }));
  assert.deepEqual(noMcp, [
    "--tools", "read,bash,tool_search,*",
    "--exclude-tools", "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
  ]);
});

test("the durable rule survives record round trips, takes part in equality, and never degrades silently", () => {
  const carrier: ExecutorToolCatalogCarrier = {};
  const source = catalogWith();
  assignExecutorToolCatalog(carrier, source);
  source.launchToolRule!.withheld.length = 0;
  assert.deepEqual(carrier.executorToolCatalog?.launchToolRule, RULE, "the record shares nothing with its input");
  const restored = normalizeExecutorToolCatalog(JSON.parse(JSON.stringify(carrier)) as ExecutorToolCatalogCarrier)!;
  assert.deepEqual(createPiWorkerToolCatalog(restored).launchToolRule, RULE);
  assert.ok(executorToolCatalogsEqual(restored, catalogWith()));
  assert.ok(!executorToolCatalogsEqual(restored, createExecutorToolCatalog(["read", "bash"], ["read"])));
  assert.ok(!executorToolCatalogsEqual(restored, catalogWith({ ...RULE, withheld: [] })));
  for (const broken of [null, [], {}, { ...RULE, withheld: "x" }, { ...RULE, ordinary: "all" }, { ...RULE, mcp: undefined }, { ...RULE, initialActive: undefined }, { ...RULE, withheld: [1] }]) {
    assert.throws(() => normalizeExecutorToolCatalog({ executorToolCatalog: { ...catalogWith(), launchToolRule: broken as never } }), /Invalid/, JSON.stringify(broken));
  }
});

interface FakeTool { name: string; description: string; exposure?: string; parameters: object }
const fakeTool = (name: string, exposure?: string): FakeTool => ({ name, description: `${name} tool`, ...(exposure ? { exposure } : {}), parameters: { type: "object", properties: {} } });

function workerHost(names: readonly FakeTool[]) {
  const registry = [...names];
  let active = registry.filter((tool) => tool.exposure !== "deferred").map((tool) => tool.name);
  const pi = {
    registerTool(definition: FakeTool) {
      registry.push(definition);
      active.push(definition.name);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...registry],
    setActiveTools: (next: string[]) => { active = [...next]; },
  };
  return { pi, registry, active: () => [...active], identity: {} };
}

test("a worker admits exactly the live names its captured rule permits, including late MCP registrations", () => {
  const host = workerHost([fakeTool("read"), fakeTool("bash"), fakeTool("codemode", "model-only"), fakeTool("ext"), fakeTool("denied_ext"), fakeTool("GitRead"), fakeTool("SubtasksStart"), fakeTool("ghost", "hidden")]);
  const manager = new DeferredToolManager(host.pi as never);
  manager.register();
  assert.equal(manager.sessionStart(host.identity, catalogWith(), true), true);
  assert.deepEqual(manager.authorizedToolNames(), ["read", "bash", "codemode", "ext"]);
  assert.deepEqual(host.active(), ["read", "codemode", "tool_search"], "deferred: only the captured initial names start active");

  host.registry.push(fakeTool("mcp__a__late", "deferred"), fakeTool("mcp__a__denied", "deferred"));
  assert.ok(manager.toolCallAllowed("mcp__a__late", true), "asynchronous MCP registration resolves under the same rule");
  assert.equal(manager.toolCallAllowed("mcp__a__denied", true), false);
  assert.match(manager.executorToolAuthorizationReason("mcp__a__denied") ?? "", /captured tool permissions/);
  assert.equal(manager.executorToolAuthorizationReason("mcp__a__not_connected"), undefined, "a permitted but absent name is not reported as denied");

  const reloaded = new DeferredToolManager(host.pi as never);
  reloaded.register();
  assert.equal(reloaded.sessionStart(host.identity, undefined, true), true);
  assert.ok(reloaded.toolCallAllowed("mcp__a__late", true) && !reloaded.toolCallAllowed("mcp__a__denied", true), "the rule outlives the one-shot bootstrap");
  assert.equal(new DeferredToolManager(host.pi as never).sessionStart(host.identity, catalogWith({ ...RULE, withheld: [] }), true), false,
    "a different rule cannot replace the captured one");
});

test("deferred tools off declares every direct rule-admitted name; without a rule the ceiling stays exact", () => {
  const tools = [fakeTool("read"), fakeTool("bash"), fakeTool("ext"), fakeTool("denied_ext")];
  const open = workerHost(tools);
  const manager = new DeferredToolManager(open.pi as never);
  manager.register();
  manager.sessionStart(open.identity, catalogWith({ ...RULE, initialActive: "all" }, ["read", "bash"]), true);
  assert.deepEqual(open.active(), ["read", "bash", "ext", "tool_search"]);

  const exact = workerHost(tools);
  const pinned = new DeferredToolManager(exact.pi as never);
  pinned.register();
  pinned.sessionStart(exact.identity, createExecutorToolCatalog(["read", "bash"]), true);
  assert.deepEqual(pinned.authorizedToolNames(), ["read", "bash"]);
});
