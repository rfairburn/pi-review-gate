import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CODEMODE_TOOL_NAME, DeferredToolManager } from "../src/deferred-tools";
import { DEFERRED_TOOL_SEARCH_NAME, createExecutorToolCatalog } from "../src/execution/tool-catalog";
import { GIT_READ_TOOL_NAME } from "../src/git-read/tool";
import type { OperatingMode } from "../src/config";
import { measureToolSchemaBaseline } from "./tool-schema-baseline-helper";

interface RegisteredTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  exposure?: string;
  parameters?: unknown;
  reachesTools?: (input?: unknown) => unknown;
  execute?: (id: string, params: unknown) => Promise<Record<string, unknown>>;
  renderResult?: (value: unknown, options: unknown, theme: unknown, context?: unknown) => unknown;
}

function tool(name: string, description: string, extra: { exposure?: string } = {}): RegisteredTool {
  return {
    name,
    description,
    ...(extra.exposure ? { exposure: extra.exposure } : {}),
    parameters: {
      type: "object",
      properties: {
        request: { type: "string", description: `${name} request with representative schema text` },
      },
      required: ["request"],
      additionalProperties: false,
    },
  } as RegisteredTool;
}

/**
 * Fake Pi host. `disabled` (default `disabled_private`) and `omit` model an
 * explicit native restriction (`--tools`/`--exclude-tools`/`--no-tools`):
 * real Pi removes such names from its registry, so they are absent from
 * getAllTools. `inactive` models a registered tool that is merely not in the
 * restored/default loadout (for example a resumed transcript that never
 * declared it) — #421: inactivity is not a restriction at the top level.
 */
function hostFixture(options: { disabled?: string[]; omit?: string[]; inactive?: string[] } = {}) {
  const definitions: RegisteredTool[] = [
    tool("read", "Read file contents."),
    tool("bash", "Execute a shell command."),
    tool("edit", "Make precise edits to a file."),
    tool("write", "Create or overwrite a file."),
    tool("ApplyPatch", "Apply a structured patch to one file."),
    tool("SubtasksStart", "Start bounded background implementation work."),
    tool("SubtasksAdd", "Add tasks to an existing background execution."),
    tool("SubtasksInspect", "Inspect background execution state."),
    tool("WebSearch", "Search the public web for current sources."),
    tool("disabled_private", "Search a private disabled service."),
  ];
  const removed = new Set([...(options.omit ?? []), ...(options.disabled ?? ["disabled_private"])]);
  for (let index = definitions.length - 1; index >= 0; index -= 1) {
    if (removed.has(definitions[index]!.name)) definitions.splice(index, 1);
  }
  const inactive = new Set(options.inactive ?? []);
  let active = definitions.map((definition) => definition.name).filter((name) => !inactive.has(name));
  const setCalls: string[][] = [];
  const sessionIdentity = {};
  const pi = {
    registerTool(definition: RegisteredTool) {
      const existing = definitions.findIndex((candidate) => candidate.name === definition.name);
      if (existing >= 0) definitions.splice(existing, 1, definition);
      else definitions.push(definition);
      if (!active.includes(definition.name)) active.push(definition.name);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...definitions],
    setActiveTools(names: string[]) {
      active = [...names];
      setCalls.push([...names]);
    },
  };
  /** Register a tool the host lists in getAllTools but left launch-inactive. */
  const registerInactive = (definition: RegisteredTool) => {
    const existing = definitions.findIndex((candidate) => candidate.name === definition.name);
    if (existing >= 0) definitions.splice(existing, 1, definition);
    else definitions.push(definition);
  };
  /** Model a registry-side disappearance (server withdrawal/unregistration). */
  const removeFromRegistry = (name: string) => {
    const index = definitions.findIndex((candidate) => candidate.name === name);
    if (index >= 0) definitions.splice(index, 1);
  };
  return {
    pi,
    sessionIdentity,
    definitions,
    setCalls,
    registerInactive,
    removeFromRegistry,
    active: () => [...active],
    search: () => {
      const registered = definitions.find((definition) => definition.name === "tool_search");
      assert.ok(registered?.execute);
      return registered.execute;
    },
  };
}

/** Host-assigned registration provenance for the extension under test (Pi's public `SourceInfo`). */
const OWN_SOURCE_INFO = {
  path: "/synthetic/extensions/pi-review-gate/index.ts",
  source: "synthetic-review-gate",
  scope: "user",
  origin: "top-level",
};

/** Another extension's provenance, which the host assigns to that extension's registrations. */
const FOREIGN_SOURCE_INFO = {
  path: "/synthetic/extensions/foreign-loader/index.ts",
  source: "synthetic-foreign-loader",
  scope: "user",
  origin: "top-level",
};

/** One published `ToolInfo` row, or a definition spread from one. */
type PublishedTool = Record<string, unknown> & { name: string };

/**
 * Model Pi 1.3/1.4's registration and publication contract on top of the fake host for the
 * loader-ownership tests. `registerTool` stores `{ definition, sourceInfo }` with the
 * provenance the HOST assigns from the REGISTERING extension (Pi's extension loader takes
 * `extension.sourceInfo` and ignores any `sourceInfo` field on the definition), and
 * `getAllTools()` publishes the projected `ToolInfo` — name, description, the parameter-schema
 * reference, prompt guidelines, exposure, namespace, annotations, `reachesTools`, and that
 * host-assigned source info — and never the executors or renderers.
 *
 * `registerForeign` performs the same registration as a DIFFERENT extension, so the host
 * assigns that extension's provenance no matter which metadata the definition copied.
 * `publishSourceInfo: false` models a host that discloses no provenance at all.
 */
function publishedMetadataHost(fixture: ReturnType<typeof hostFixture>, options: { publishSourceInfo?: boolean } = {}) {
  const publishSourceInfo = options.publishSourceInfo !== false;
  const assignedProvenance = new Map<string, Record<string, unknown>>();
  const registerOnHost = fixture.pi.registerTool.bind(fixture.pi);
  const host = fixture.pi as unknown as {
    registerTool: (definition: RegisteredTool) => void;
    getAllTools: () => unknown[];
  };
  const register = (sourceInfo: Record<string, unknown>, definition: PublishedTool | RegisteredTool) => {
    assignedProvenance.set(definition.name, sourceInfo);
    registerOnHost(definition as unknown as RegisteredTool);
  };
  host.registerTool = (definition) => register({ ...OWN_SOURCE_INFO }, definition);
  host.getAllTools = () => fixture.definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    exposure: definition.exposure ?? "direct",
    ...(definition.reachesTools !== undefined ? { reachesTools: definition.reachesTools } : {}),
    ...(publishSourceInfo
      ? {
          sourceInfo: assignedProvenance.get(definition.name)
            ?? { path: `builtin:${definition.name}`, source: "builtin", scope: "user", origin: "top-level" },
        }
      : {}),
  }));
  return {
    /** Register under another extension's host-assigned provenance. */
    registerForeign: (definition: PublishedTool | RegisteredTool) => register({ ...FOREIGN_SOURCE_INFO }, definition),
    /** The `ToolInfo` the host currently publishes for one name. */
    published: (name: string) => host.getAllTools()
      .find((entry) => (entry as { name?: string }).name === name) as PublishedTool | undefined,
  };
}

test("write starts active only when authorized and not in planning (#45)", () => {
  for (const mode of ["execute", "orchestrate", "plan-research"] as const) {
    for (const launch of ["registered", "excluded", "restored-inactive"] as const) {
      // "excluded" is an explicit native restriction (absent from Pi's
      // registry); "restored-inactive" is a registered write that a resumed
      // transcript's loadout simply did not declare (#421): not a restriction.
      const fixture = hostFixture({
        disabled: launch === "excluded" ? ["write"] : [],
        inactive: launch === "restored-inactive" ? ["write"] : [],
      });
      const manager = new DeferredToolManager(fixture.pi, () => mode);
      manager.register();
      manager.sessionStart(fixture.sessionIdentity);
      assert.equal(fixture.active().includes("write"), launch !== "excluded" && mode !== "plan-research", `${mode}/${launch}`);
      assert.equal(manager.authorizedToolNames()?.includes("write"), launch !== "excluded", `${mode}/${launch} authority`);
    }
  }
});

test("the live tool-availability filter narrows discovery, activation, and direct/nested calls without expanding captured authority", async () => {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool("YouShouldKnow", "Show the user a notice with a title and full body."));
  let enabled = true;
  const manager = new DeferredToolManager(
    fixture.pi,
    undefined,
    (name) => name !== "YouShouldKnow" || enabled,
  );
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  assert.ok(manager.authorizedToolNames()?.includes("YouShouldKnow"));
  assert.ok(manager.startupGuidance()?.includes("YouShouldKnow"));
  assert.equal(fixture.active().includes("YouShouldKnow"), false, "the authorized notice tool is deferred, not currently activated");
  assert.equal(manager.isToolDiscoveryEligible("YouShouldKnow"), true, "prompt eligibility uses the authorized discovery ceiling, not activation");
  const available = await fixture.search()("notice-on", { query: "YouShouldKnow" });
  assert.deepEqual((available.details as { activated: string[] }).activated, ["YouShouldKnow"]);
  assert.ok(manager.toolCallAllowed("YouShouldKnow"));
  assert.ok(manager.toolCallAllowed("YouShouldKnow", true));

  enabled = false;
  manager.setDeferredEnabled(true);
  assert.equal(fixture.active().includes("YouShouldKnow"), false);
  assert.equal(manager.authorizedToolNames()?.includes("YouShouldKnow"), false);
  assert.equal(manager.startupGuidance()?.includes("YouShouldKnow"), false);
  assert.equal(manager.isToolDiscoveryEligible("YouShouldKnow"), false, "live availability-off suppresses prompt eligibility");
  const unavailable = await fixture.search()("notice-off", { query: "YouShouldKnow" });
  assert.deepEqual((unavailable.details as { activated: string[] }).activated, []);
  assert.equal(manager.toolCallAllowed("YouShouldKnow"), false, "direct calls are denied live");
  assert.equal(manager.toolCallAllowed("YouShouldKnow", true), false, "nested calls are denied live");

  enabled = true;
  manager.setDeferredEnabled(true);
  assert.ok(manager.authorizedToolNames()?.includes("YouShouldKnow"), "re-enable only restores the name within the captured boundary");
  assert.ok(manager.toolCallAllowed("YouShouldKnow"), "the existing activation is restored only after availability returns");
});

test("a captured worker catalog does not gain initial write activation on restore (#45)", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  const catalog = { allowedToolCatalog: ["read", "write"], initialActiveTools: ["read"] };
  manager.sessionStart(fixture.sessionIdentity, catalog, true);
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);
  assert.deepEqual(catalog.initialActiveTools, ["read"]);
});

test("planning unloads activated write tools and hides them from discovery and inventory", async () => {
  const fixture = hostFixture();
  let mode: OperatingMode = "orchestrate";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load-write", { query: "write" });
  assert.ok(fixture.active().includes("write"));
  const before = fixture.active();

  mode = "plan-research";
  manager.reapply();
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);
  for (const name of ["write", "edit", "bash", "ApplyPatch", "SubtasksStart", "SubtasksAdd"]) {
    assert.ok(!manager.startupGuidance()?.includes(`"${name}"`));
    const result = await fixture.search()("try-removed", { query: name });
    assert.match(JSON.stringify(result), /No authorized tools matched/);
    assert.ok(!fixture.active().includes(name));
  }
  await fixture.search()("load-read-only", { query: "WebSearch" });
  assert.deepEqual(fixture.active(), ["read", "tool_search", "WebSearch"]);
  mode = "execute";
  manager.reapply();
  assert.deepEqual(fixture.active(), [...before, "WebSearch"]);
  assert.ok(!fixture.active().includes("disabled_private"));
});

test("planning filters full-active settings and repeated host reapplication", () => {
  const fixture = hostFixture();
  let mode: OperatingMode = "plan-research";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);
  manager.setDeferredEnabled(false);
  assert.deepEqual(fixture.active(), ["read", "SubtasksInspect", "WebSearch", "tool_search"]);
  fixture.pi.setActiveTools(["write"]);
  manager.reapply();
  assert.ok(!fixture.active().includes("write"));
  mode = "orchestrate";
  manager.reapply();
  assert.ok(fixture.active().includes("write"));
  assert.ok(!fixture.active().includes("disabled_private"));
});

test("first session request is shrunk to the authorized conservative set and loader", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);

  assert.equal(manager.register(), true);
  const searchDefinition = fixture.definitions.find((definition) => definition.name === "tool_search")!;
  assert.match(searchDefinition.description ?? "", /query only exact tool names/);
  assert.match(searchDefinition.promptSnippet ?? "", /only exact tool names when known, without descriptive words/);
  assert.match(
    String((searchDefinition.parameters as { properties?: { query?: { description?: string } } }).properties?.query?.description),
    /Never mix known names with descriptive words/,
  );
  assert.ok(fixture.active().includes("WebSearch"), "registration alone does not shrink before session_start");
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);

  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"]);
  assert.deepEqual(manager.authorizedToolNames(), [
    "read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "WebSearch",
  ], "worker authorization remains the complete pre-shrink catalog");

  fixture.pi.registerTool(tool("post_capture", "Registered after the original authorization boundary."));
  const recreatedPi = {
    registerTool: fixture.pi.registerTool,
    getActiveTools: fixture.pi.getActiveTools,
    getAllTools: fixture.pi.getAllTools,
    setActiveTools: fixture.pi.setActiveTools,
  };
  const reloaded = new DeferredToolManager(recreatedPi);
  reloaded.register();
  reloaded.sessionStart(fixture.sessionIdentity);
  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"]);
  // #224: a Pi-permitted tool registered after capture joins the authority at
  // the next reconciliation (registry diff) but never the declared set until
  // tool_search loads it.
  assert.ok(reloaded.authorizedToolNames()?.includes("post_capture"), "top-level reconcile adopts late registrations");
  assert.ok(!fixture.active().includes("post_capture"), "host auto-activation is not promoted to declaration");
});

test("configured worker catalogs use the durable initial subset without narrowing authorization", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();

  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "write", "WebSearch"],
    initialActiveTools: ["read"],
  }), true);
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);
  assert.deepEqual(manager.authorizedToolNames(), ["read", "write", "WebSearch"]);
  // Stable discovery set: authorized catalog minus baseline-loaded role tools
  // ("read" and tool_search itself). Baseline omission keeps the inventory
  // byte-stable while deferred tools activate.
  const inventory = manager.startupGuidance() ?? "";
  assert.match(inventory, /"write" \(Create or overwrite a file\)/);
  assert.match(inventory, /"WebSearch" \(Search the public web for current sources\)/);
  assert.doesNotMatch(inventory, /"read"|"tool_search"/);
  assert.match(inventory, /exact name/);
  assert.match(inventory, /next turn/);
  assert.doesNotMatch(inventory, /parameters|properties|Supports images/);

  const reloaded = new DeferredToolManager(fixture.pi);
  reloaded.register();
  assert.equal(
    reloaded.sessionStart(fixture.sessionIdentity, undefined, true),
    true,
    "same-session extension reload reuses the captured one-shot bootstrap",
  );
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);

  const result = await fixture.search()("search", { query: "public web" });
  assert.deepEqual((result.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.deepEqual(fixture.active(), ["read", "tool_search", "WebSearch"]);
});

test("a retained dynamic host boundary cannot become a configured worker ceiling", () => {
  const fixture = hostFixture();
  const hostManager = new DeferredToolManager(fixture.pi);
  hostManager.register();
  assert.equal(hostManager.sessionStart(fixture.sessionIdentity), true);
  const hostCatalog = createExecutorToolCatalog(
    hostManager.authorizedToolNames()!,
    ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart"],
  );

  const workerReload = new DeferredToolManager(fixture.pi);
  workerReload.register();
  assert.equal(
    workerReload.sessionStart(fixture.sessionIdentity, hostCatalog, true),
    false,
    "dynamic host authority cannot be reinterpreted as a frozen worker ceiling",
  );
  assert.equal(workerReload.authorizedToolNames(), undefined);
});

test("role-filtered research inventory lists only deferred discovery names without mutation tools or schemas", () => {
  const fixture = hostFixture();
  const browserNames = [
    "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
    "BrowserScroll", "BrowserHover", "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
  ];
  for (const name of browserNames) fixture.pi.registerTool(tool(name, `Private schema description for ${name}.`));
  fixture.pi.registerTool(tool("BrowserClick", "Excluded interaction tool."));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch", ...browserNames],
    initialActiveTools: ["read"],
  });

  const inventory = manager.startupGuidance() ?? "";
  // "read" is baseline-loaded for this role and tool_search is baseline:
  // neither may appear; every deferred discovery tool does.
  assert.doesNotMatch(inventory, /"read"|"tool_search"/);
  for (const name of ["WebSearch", ...browserNames]) {
    assert.match(inventory, new RegExp(`"${name}" \\(`));
  }
  assert.doesNotMatch(inventory, /"(?:bash|edit|write|ApplyPatch|BrowserClick)"/);
  // Compact purposes come from canonical catalog metadata only, bounded, and
  // never include excluded tools, schema text, or second copies of the list.
  for (const [, purpose] of inventory.matchAll(/"[^"]+" \(([^)]*)\)/g)) {
    assert.ok(purpose.length <= 60, `purpose too long (${purpose.length})`);
  }
  assert.doesNotMatch(inventory, /Excluded interaction|parameters|properties/);
  for (const name of browserNames) {
    assert.equal([...inventory.matchAll(new RegExp(`"${name}"`, "g"))].length, 1, `${name} is listed exactly once`);
  }
});

test("configured worker boundaries reject unavailable and unauthorized tools", async () => {
  // Worker hard gate: a registered ceiling name the native launch did not
  // activate is a broken worker bootstrap (unchanged by #421, which applies
  // only to the top-level dynamic boundary).
  const fixture = hostFixture({ disabled: [], inactive: ["WebSearch", "disabled_private"] });
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();

  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read"],
  }), false, "a durable name absent from the native launch allowlist fails closed");
  assert.equal(manager.authorizedToolNames(), undefined);
  assert.equal(fixture.active().includes("tool_search"), false);

  const result = await fixture.search()("unauthorized", { query: "private disabled" });
  assert.equal(result.isError, true);
  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart"]);
});

test("disabled deferred mode starts full-active and local toggles apply immediately", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);

  const authorized = manager.authorizedToolNames()!;
  assert.deepEqual(fixture.active(), [...authorized, "tool_search"]);
  assert.doesNotMatch(manager.startupGuidance() ?? "", /inactive|next turn/);

  assert.equal(manager.setDeferredEnabled(true), true);
  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"]);
  assert.match(manager.startupGuidance() ?? "", /inactive.*exact name.*next turn/);

  await fixture.search()("load-web", { query: "WebSearch" });
  assert.ok(fixture.active().includes("WebSearch"));
  assert.equal(manager.setDeferredEnabled(true), true, "saving the unchanged setting succeeds");
  assert.ok(fixture.active().includes("WebSearch"), "saving unrelated settings does not unload activated tools");

  assert.equal(manager.setDeferredEnabled(false), true);
  assert.deepEqual(fixture.active(), [...authorized, "tool_search"]);
});

test("configured worker with deferred mode disabled starts every durable authorized tool", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "write", "WebSearch"],
    initialActiveTools: ["read", "write", "WebSearch"],
  }, true);

  assert.deepEqual(fixture.active(), ["read", "write", "WebSearch", "tool_search"]);
  assert.doesNotMatch(manager.startupGuidance() ?? "", /inactive|next turn/);
});

test("search deterministically and additively activates authorized matches only", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const result = await fixture.search()("search", { query: "background" });

  assert.equal(result.isError, false);
  assert.deepEqual((result.details as { matched: string[] }).matched, [
    "SubtasksAdd", "SubtasksInspect", "SubtasksStart",
  ]);
  assert.deepEqual((result.details as { activated: string[] }).activated, ["SubtasksAdd", "SubtasksInspect"]);
  assert.deepEqual(fixture.active(), [
    "read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search", "SubtasksAdd", "SubtasksInspect",
  ]);
  assert.match(String((result.content as Array<{ text: string }>)[0]?.text), /did not perform the operation/);
});

test("search matches any query term so multiple exact or descriptive tool names activate together", async () => {
  for (const query of ["WebSearch WebFetch", "web search fetch browser weather"]) {
    const fixture = hostFixture();
    fixture.pi.registerTool(tool("WebFetch", "Fetch and extract a public web page."));
    const manager = new DeferredToolManager(fixture.pi);
    manager.register();
    manager.sessionStart(fixture.sessionIdentity);

    const result = await fixture.search()("multi-web", { query });
    const details = result.details as { matched: string[]; activated: string[] };
    assert.deepEqual(details.matched, ["WebFetch", "WebSearch"]);
    assert.deepEqual(details.activated, ["WebFetch", "WebSearch"]);
    assert.ok(fixture.active().includes("WebFetch"));
    assert.ok(fixture.active().includes("WebSearch"));
  }
});

test("queries with more than twelve unique terms remain valid and use every term", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const noise = Array.from({ length: 13 }, (_unused, index) => `noise${index + 1}`);
  const result = await fixture.search()("many-terms", { query: [...noise, "overwrite"].join(" ") });

  assert.equal(result.isError, false);
  assert.deepEqual((result.details as { matched: string[] }).matched, ["write"]);
  assert.deepEqual((result.details as { activated: string[] }).activated, [], "write was already active");
  assert.ok(fixture.active().includes("write"));
});

test("large Unicode term sets cannot cross exact, split-name, and description tiers", async () => {
  const fixture = hostFixture();
  const unicodeTerms = Array.from({ length: 105 }, (_unused, index) => String.fromCodePoint(0x4e00 + index));
  fixture.pi.registerTool(tool("NeedleRunner", "Run the focused operation."));
  fixture.pi.registerTool(tool("DescriptionHeavy", unicodeTerms.join(" ")));
  fixture.pi.registerTool(tool("ExactFocus", "Load the exact candidate."));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const nameQuery = [...unicodeTerms, "needle"].join(" ");
  assert.ok(nameQuery.length <= 256);
  const nameResult = await fixture.search()("large-name-tier", { query: nameQuery });
  assert.deepEqual((nameResult.details as { matched: string[] }).matched, ["NeedleRunner"]);
  assert.deepEqual((nameResult.details as { activated: string[] }).activated, ["NeedleRunner"]);
  assert.equal(fixture.active().includes("DescriptionHeavy"), false);

  const exactQuery = [...unicodeTerms, "needle", "ExactFocus"].join(" ");
  assert.ok(exactQuery.length <= 256);
  const exactResult = await fixture.search()("large-exact-tier", { query: exactQuery });
  assert.deepEqual((exactResult.details as { matched: string[] }).matched, ["ExactFocus"]);
  assert.deepEqual((exactResult.details as { activated: string[] }).activated, ["ExactFocus"]);
  assert.equal(fixture.active().includes("DescriptionHeavy"), false);
});

test("every authorized tool in a strongest tier is activated and reported alphabetically within the native limit", async () => {
  const fixture = hostFixture();
  const strongest = Array.from({ length: 10 }, (_unused, index) => `BatchTool${String(index).padStart(2, "0")}`);
  for (const name of [...strongest].reverse()) fixture.pi.registerTool(tool(name, "Run one grouped operation."));
  fixture.pi.registerTool(tool("DescriptionOnly", "Process a batch through a weaker description match."));
  fixture.pi.registerTool(tool("BatchPrivate", "Unauthorized matching tool."));

  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", ...[...strongest].reverse(), "DescriptionOnly"],
    initialActiveTools: ["read"],
  });

  // The native default limit (8) caps the strongest-tier results of one call:
  // matching and tiering are untouched, the cap keeps the first entries in the
  // existing order, and the omitted count reports exactly what it withheld.
  const result = await fixture.search()("wide-tier", { query: "batch" });
  const details = result.details as { matched: string[]; activated: string[]; omitted: number };
  assert.equal(result.isError, false);
  assert.deepEqual(details.matched, strongest.slice(0, 8));
  assert.deepEqual(details.activated, strongest.slice(0, 8));
  assert.equal(details.omitted, 2);
  assert.deepEqual(fixture.active(), ["read", "tool_search", ...strongest.slice(0, 8)]);
  const text = String((result.content as Array<{ text: string }>)[0]?.text);
  assert.equal(text.includes("BatchPrivate"), false, "unauthorized names are not disclosed");
  assert.equal(text.includes("DescriptionOnly"), false, "weaker matches are not reported or activated");
  assert.match(text, new RegExp(`Matched authorized tools: ${strongest.slice(0, 8).join(", ")}\\.`));
  assert.match(text, /2 additional strongest-tier match\(es\) were omitted by the limit/);
  assert.match(text, /next turn/);

  // A supplied positive integer lifts the cap for that call only: every
  // remaining strongest-tier tool activates and nothing is omitted.
  const uncapped = await fixture.search()("wide-tier-uncapped", { query: "batch", limit: 10 });
  const uncappedDetails = uncapped.details as {
    matched: string[]; activated: string[]; alreadyActive: string[]; omitted: number;
  };
  assert.equal(uncapped.isError, false);
  assert.deepEqual(uncappedDetails.matched, strongest);
  assert.deepEqual(uncappedDetails.activated, ["BatchTool08", "BatchTool09"]);
  assert.deepEqual(uncappedDetails.alreadyActive, strongest.slice(0, 8));
  assert.equal(uncappedDetails.omitted, 0);
  assert.deepEqual(fixture.active(), ["read", "tool_search", ...strongest]);
});

test("exact tool names suppress weaker generic-word matches", async () => {
  for (const [query, expected] of [
    ["WebSearch web search tool", "WebSearch"],
    ["WebFetch fetch webpage content", "WebFetch"],
  ] as const) {
    const fixture = hostFixture();
    fixture.pi.registerTool(tool("WebFetch", "Fetch and extract public webpage content."));
    fixture.pi.registerTool(tool("BrowserExtract", "Use a browser to extract web content."));
    const manager = new DeferredToolManager(fixture.pi);
    manager.register();
    manager.sessionStart(fixture.sessionIdentity);

    const result = await fixture.search()("exact-web", { query });
    const details = result.details as { matched: string[]; activated: string[] };
    assert.deepEqual(details.matched, [expected]);
    assert.deepEqual(details.activated, [expected]);
  }
});

test("browser interaction tools are role-authorized, deferred, and discoverable by exact name", async () => {
  const fixture = hostFixture();
  for (const definition of [
    tool("BrowserOpen", "Open an isolated observational browser session."),
    tool("BrowserNavigate", "Navigate an isolated browser tab."),
    tool("BrowserSnapshot", "Read a bounded semantic browser snapshot."),
    tool("BrowserConsole", "Read bounded console diagnostics."),
    tool("BrowserNetwork", "Read bounded network diagnostics."),
    tool("BrowserInspect", "Inspect one fresh semantic ref."),
    tool("BrowserScreenshot", "Capture bounded visual browser evidence."),
    tool("BrowserScroll", "Perform bounded semantic scrolling."),
    tool("BrowserHover", "Hover a current semantic ref."),
    tool("BrowserClick", "Click a current semantic ref under policy."),
    tool("BrowserFill", "Replace a bounded editable value under policy."),
    tool("BrowserType", "Append bounded text under policy."),
    tool("BrowserSelect", "Select exact options under policy."),
    tool("BrowserPress", "Press one bounded key under policy."),
    tool("BrowserUpload", "Upload explicitly chosen host files into a file input under policy."),
    tool("BrowserDownloadSave", "Save retained pending downloads to explicitly chosen destinations under policy."),
    tool("BrowserClipboard", "Read or replace bounded browser clipboard text under policy."),
    tool("BrowserWait", "Wait for bounded observational conditions."),
    tool("BrowserHistory", "Inspect bounded session history."),
    tool("BrowserTabs", "Manage bounded owned browser tabs."),
    tool("BrowserClose", "Close a browser session deterministically."),
  ]) {
    fixture.pi.registerTool(definition);
  }
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const browserNames = [
    "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
    "BrowserScroll", "BrowserHover", "BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress",
    "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard",
    "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
  ];
  for (const name of browserNames) {
    assert.ok(manager.authorizedToolNames()?.includes(name));
    assert.equal(fixture.active().includes(name), false, `${name} must not be initially active`);
    assert.match(manager.startupGuidance() ?? "", new RegExp(`"${name}" \\(`));
  }
  // Compact purposes from canonical metadata are expected; schemas are not.
  assert.doesNotMatch(manager.startupGuidance() ?? "", /parameters|properties/);
  const result = await fixture.search()("browser", { query: "BrowserSnapshot" });
  assert.deepEqual((result.details as { matched: string[] }).matched, ["BrowserSnapshot"]);
  assert.deepEqual((result.details as { activated: string[] }).activated, ["BrowserSnapshot"]);
  assert.ok(fixture.active().includes("BrowserSnapshot"));
  assert.equal(fixture.active().includes("BrowserOpen"), false);

  const screenshot = await fixture.search()("screenshot", { query: "BrowserScreenshot" });
  assert.deepEqual((screenshot.details as { matched: string[] }).matched, ["BrowserScreenshot"]);
  assert.deepEqual((screenshot.details as { activated: string[] }).activated, ["BrowserScreenshot"]);
  assert.ok(fixture.active().includes("BrowserScreenshot"));

  for (const name of ["BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScroll", "BrowserHover", "BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress", "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard", "BrowserWait", "BrowserHistory", "BrowserTabs"]) {
    const loaded = await fixture.search()(`load-${name}`, { query: name });
    assert.deepEqual((loaded.details as { matched: string[] }).matched, [name]);
    assert.deepEqual((loaded.details as { activated: string[] }).activated, [name]);
    assert.ok(fixture.active().includes(name));
  }
});

test("invalid and unmatched searches do not change the active set", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const before = fixture.active();

  const invalid = await fixture.search()("invalid", { query: "   " });
  assert.equal(invalid.isError, true);
  assert.deepEqual(fixture.active(), before);

  const unmatched = await fixture.search()("unmatched", { query: "nonexistent-capability-token" });
  assert.equal(unmatched.isError, false);
  assert.deepEqual((unmatched.details as { activated: string[] }).activated, []);
  assert.deepEqual(fixture.active(), before);
});

test("late top-level registrations join authority while disabled names stay excluded (#224)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  fixture.pi.registerTool(tool("new_private", "Search newly registered private records."));
  assert.ok(fixture.active().includes("new_private"), "fixture models Pi activating a newly registered tool");
  // The reconciled desired set strips the unmanaged activation on the next write.
  manager.reapply();
  assert.equal(fixture.active().includes("new_private"), false, "host auto-activation is not promoted to declaration");
  assert.ok(manager.authorizedToolNames()?.includes("new_private"), "top-level registry adoption authorizes late registrations");
  const newlyRegistered = await fixture.search()("new", { query: "newly registered private" });
  assert.deepEqual((newlyRegistered.details as { activated: string[] }).activated, ["new_private"]);
  assert.ok(fixture.active().includes("new_private"), "search loading is the required activation step");
  assert.ok(manager.toolCallAllowed("new_private"), "declared adopted tool is callable");

  // A name the registry knew at capture but never authorized stays excluded:
  // capture-time exclusions are not "new registrations" and never adopt.
  const disabled = await fixture.search()("disabled", { query: "disabled private" });
  assert.deepEqual((disabled.details as { activated: string[] }).activated, []);
  assert.equal(fixture.active().includes("disabled_private"), false);
  assert.equal(manager.authorizedToolNames()?.includes("disabled_private"), false);
  assert.equal(manager.toolCallAllowed("disabled_private"), false);
});

test("session restart and a recreated ExtensionAPI wrapper reuse the session authorization boundary", async () => {
  const fixture = hostFixture();
  const first = new DeferredToolManager(fixture.pi);
  first.register();
  first.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"));

  first.sessionStart(fixture.sessionIdentity);
  const initial = ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"];
  assert.deepEqual(fixture.active(), initial, "another session_start resets to the same initial set");

  fixture.pi.registerTool(tool("reload_private", "A tool registered only after the original authorization capture."));
  assert.ok(fixture.active().includes("reload_private"));
  const recreatedPi = {
    registerTool: fixture.pi.registerTool,
    getActiveTools: fixture.pi.getActiveTools,
    getAllTools: fixture.pi.getAllTools,
    setActiveTools: fixture.pi.setActiveTools,
  };
  assert.notEqual(recreatedPi, fixture.pi, "reload uses a distinct ExtensionAPI wrapper");
  const reloaded = new DeferredToolManager(recreatedPi);
  reloaded.register();
  reloaded.sessionStart(fixture.sessionIdentity);
  assert.deepEqual(fixture.active(), initial);
  const result = await fixture.search()("reload-load", { query: "public web" });
  assert.deepEqual((result.details as { activated: string[] }).activated, ["WebSearch"]);
  // #224: a registration between incarnations joins authority at the reload
  // reconciliation and is loadable by search afterwards.
  const reloadPrivate = await fixture.search()("reload-private", { query: "original authorization capture" });
  assert.deepEqual((reloadPrivate.details as { activated: string[] }).activated, ["reload_private"]);
  assert.ok(reloaded.authorizedToolNames()?.includes("reload_private"));
  assert.ok(fixture.active().includes("reload_private"));
});

test("distinct session identities capture isolated authorization catalogs", async () => {
  const firstFixture = hostFixture();
  const secondFixture = hostFixture({ disabled: ["WebSearch"] });
  const first = new DeferredToolManager(firstFixture.pi);
  const second = new DeferredToolManager(secondFixture.pi);
  first.register();
  second.register();

  assert.equal(first.sessionStart(firstFixture.sessionIdentity), true);
  assert.equal(second.sessionStart(secondFixture.sessionIdentity), true);
  assert.equal(first.authorizedToolNames()?.includes("WebSearch"), true);
  assert.equal(first.authorizedToolNames()?.includes("disabled_private"), false);
  assert.equal(second.authorizedToolNames()?.includes("WebSearch"), false);
  assert.equal(second.authorizedToolNames()?.includes("disabled_private"), true);

  const secondPrivate = await secondFixture.search()("second-private", { query: "private disabled service" });
  assert.deepEqual((secondPrivate.details as { activated: string[] }).activated, ["disabled_private"]);
  const secondWeb = await secondFixture.search()("second-web", { query: "public web" });
  assert.deepEqual((secondWeb.details as { activated: string[] }).activated, []);

  const firstWeb = await firstFixture.search()("first-web", { query: "public web" });
  assert.deepEqual((firstWeb.details as { activated: string[] }).activated, ["WebSearch"]);
  const firstPrivate = await firstFixture.search()("first-private", { query: "private disabled service" });
  assert.deepEqual((firstPrivate.details as { activated: string[] }).activated, []);
});

test("configured worker activation is isolated between task sessions", async () => {
  const firstFixture = hostFixture();
  const secondFixture = hostFixture();
  const first = new DeferredToolManager(firstFixture.pi);
  const second = new DeferredToolManager(secondFixture.pi);
  first.register();
  second.register();
  first.sessionStart(firstFixture.sessionIdentity, {
    allowedToolCatalog: ["read", "write"],
    initialActiveTools: ["read"],
  });
  second.sessionStart(secondFixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read"],
  });

  const firstLoad = await firstFixture.search()("first", { query: "overwrite file" });
  assert.deepEqual((firstLoad.details as { activated: string[] }).activated, ["write"]);
  const secondCannotLoadFirst = await secondFixture.search()("second-write", { query: "overwrite file" });
  assert.deepEqual((secondCannotLoadFirst.details as { activated: string[] }).activated, []);
  const secondLoad = await secondFixture.search()("second-web", { query: "public web" });
  assert.deepEqual((secondLoad.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.equal(firstFixture.active().includes("WebSearch"), false);
});

test("session startup fails closed without a stable identity", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();

  assert.equal(manager.sessionStart(undefined), false);
  assert.equal(manager.authorizedToolNames(), undefined);
  const restrictive = ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart"];
  assert.deepEqual(fixture.active(), restrictive);
  assert.deepEqual(fixture.setCalls, [restrictive]);

  fixture.pi.registerTool(tool("late_without_identity", "Registered after fail-closed startup."));
  assert.ok(fixture.active().includes("late_without_identity"));
  manager.reapply();
  assert.deepEqual(fixture.active(), restrictive, "request boundaries retain the fail-closed active set");

  const unavailable = await fixture.search()("unavailable", { query: "public web" });
  assert.equal(unavailable.isError, true);
  assert.match(String((unavailable.content as Array<{ text: string }>)[0]?.text), /unavailable until session startup completes/);
});

test("the first-request deferred schema remains smaller with write initially active", () => {
  const fixture = hostFixture();
  const before = measureToolSchemaBaseline(fixture.active(), fixture.definitions);
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const after = measureToolSchemaBaseline(fixture.active(), fixture.definitions);

  assert.ok(fixture.active().includes("write"));
  assert.ok(!fixture.active().includes("WebSearch"));
  assert.ok(after.activeToolCount < before.activeToolCount);
  assert.ok(
    after.serializedSchemaBytes < before.serializedSchemaBytes,
    `expected schema reduction (${before.serializedSchemaBytes} -> ${after.serializedSchemaBytes})`,
  );
});

test("launch-authorized native discovery is active from the first request in every operating mode (#71)", () => {
  // Discovery that is already active stays active too.
  const fixture = hostFixture();
  for (const name of ["grep", "find", "ls"]) {
    fixture.pi.registerTool(tool(name, `Native read-only discovery via ${name}.`));
  }
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // Active from the first request, with no tool_search activation step.
  assert.ok(fixture.active().includes("grep"));
  assert.ok(fixture.active().includes("find"));
  assert.ok(fixture.active().includes("ls"));
  // The durable parent authorization keeps them for research inheritance.
  const authorized = manager.authorizedToolNames()!;
  for (const name of ["grep", "find", "ls"]) {
    assert.ok(authorized.includes(name), `${name} stays authorized for delegated research`);
  }
  // Baseline-loaded discovery is deliberately omitted from the startup
  // inventory (stable discovery set), while staying authorized and active.
  assert.doesNotMatch(manager.startupGuidance() ?? "", /"grep"|"find"|"ls"/);

  // Plan/research keeps read-only discovery while unloading write-capable tools.
  mode = "plan-research";
  manager.reapply();
  for (const name of ["grep", "find", "ls"]) assert.ok(fixture.active().includes(name));
  for (const name of ["bash", "edit", "write", "ApplyPatch", "SubtasksStart"]) {
    assert.ok(!fixture.active().includes(name), `${name} stays unloaded in plan-research`);
  }

  // Mode cycling never deactivates otherwise-authorized discovery.
  mode = "orchestrate";
  manager.reapply();
  for (const name of ["grep", "find", "ls"]) assert.ok(fixture.active().includes(name));
  mode = "execute";
  manager.reapply();
  for (const name of ["grep", "find", "ls"]) assert.ok(fixture.active().includes(name));
});

test("registered-but-inactive native discovery becomes active by default in every mode (#71)", async () => {
  // Pi's default startup and --no-builtin-tools both leave discovery registered
  // but inactive. Registry-authorized discovery is always on in this extension.
  const fixture = hostFixture({ disabled: [], inactive: ["disabled_private"] });
  for (const name of ["grep", "find", "ls"]) {
    fixture.registerInactive(tool(name, `Native read-only discovery via ${name}.`));
  }
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  for (const name of ["grep", "find", "ls"]) {
    assert.ok(fixture.active().includes(name), `${name} is active without discovery`);
    assert.equal(manager.authorizedToolNames()?.includes(name), true);
    // Active-by-default discovery is baseline: absent from the inventory.
    assert.doesNotMatch(manager.startupGuidance() ?? "", new RegExp(`"${name}"`));
  }
  for (const next of ["orchestrate", "plan-research", "execute"] as const) {
    mode = next;
    manager.reapply();
    for (const name of ["grep", "find", "ls"]) assert.ok(fixture.active().includes(name));
  }
  assert.ok(!fixture.active().includes("disabled_private"), "other inactive tools are not promoted");
  // #421: they are discovery candidates at the top level, loaded only by tool_search.
  assert.equal(manager.isToolDiscoveryEligible("disabled_private"), true);
  assert.equal(manager.toolCallAllowed("disabled_private"), false, "an undeclared candidate is not callable before loading");
});

test("explicit registry removal keeps discovery tools inactive, unauthorized, and undiscoverable (#71)", async () => {
  // --tools/--exclude-tools/--no-tools remove names from the host registry;
  // the extension never re-authorizes an absent name.
  const fixture = hostFixture({ omit: ["grep", "find", "ls"] });
  let mode: OperatingMode = "plan-research";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  for (const name of ["grep", "find", "ls"]) {
    assert.ok(!fixture.active().includes(name), `${name} stays excluded`);
    assert.equal(manager.authorizedToolNames()?.includes(name), false);
    assert.doesNotMatch(manager.startupGuidance() ?? "", new RegExp(`"${name}"`));
  }
  const result = await fixture.search()( "excluded", { query: "grep" });
  assert.match(JSON.stringify(result), /No authorized tools matched/);

  // Mode cycling does not widen an explicit exclusion either.
  mode = "orchestrate";
  manager.reapply();
  for (const name of ["grep", "find", "ls"]) assert.ok(!fixture.active().includes(name));
});

test("configured worker catalogs activate authorized discovery from the first request (#71)", async () => {
  const fixture = hostFixture();
  for (const name of ["grep", "find", "ls"]) {
    fixture.pi.registerTool(tool(name, `Native read-only discovery via ${name}.`));
  }
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "grep", "find", "ls", "WebSearch"],
    initialActiveTools: ["read", "grep", "find", "ls"],
  }, true), true);

  // The durable initial subset is active at startup; no tool_search call is
  // needed before the first discovery call.
  assert.deepEqual(fixture.active(), ["read", "grep", "find", "ls", "tool_search"]);
  assert.deepEqual(manager.authorizedToolNames(), ["read", "grep", "find", "ls", "WebSearch"]);
});

test("synthetic nested repository: discovery tools are active and callable without guessed paths (#71/#72)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-discovery-"));
  try {
    await mkdir(join(root, "stack", "modules", "vpc"), { recursive: true });
    await writeFile(join(root, "stack", "main.tf"), "module \"vpc\" {\n  source = \"./modules/vpc\"\n}\n");
    await writeFile(join(root, "stack", "modules", "vpc", "main.tf"), "resource \"aws_vpc\" \"main\" {\n  cidr_block = \"10.0.0.0/16\"\n}\n");
    await writeFile(join(root, "stack", "variables.tf"), "variable \"cidr\" {\n  default = \"10.0.0.0/16\"\n}\n");

    const fixture = hostFixture();
    // Synthetic stand-ins for Pi's native read/grep/find: production code
    // reuses the host's real implementations; the fixture proves the policy
    // leaves the native tools callable rather than merely prompt-listed.
    const walk = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...await walk(full));
        else files.push(full);
      }
      return files;
    };
    fixture.pi.registerTool({
      name: "read",
      description: "Read a file's contents.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: async (_id: string, rawParams: unknown) => {
        const params = rawParams as { path: string };
        return {
          content: [{ type: "text", text: await readFile(params.path, "utf8") }],
          details: {},
        };
      },
    });
    fixture.pi.registerTool({
      name: "find",
      description: "Find files matching a pattern under a path.",
      parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"], additionalProperties: false },
      execute: async () => ({
        content: [{ type: "text", text: (await walk(root)).filter((path) => path.endsWith(".tf")).sort().join("\n") }],
        details: {},
      }),
    });
    fixture.pi.registerTool({
      name: "grep",
      description: "Search file contents for a pattern.",
      parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"], additionalProperties: false },
      execute: async (_id: string, rawParams: unknown) => {
        const params = rawParams as { pattern: string };
        const matches: string[] = [];
        for (const path of (await walk(root)).filter((path) => path.endsWith(".tf")).sort()) {
          if ((await readFile(path, "utf8")).includes(params.pattern)) matches.push(path);
        }
        return { content: [{ type: "text", text: matches.join("\n") }], details: {} };
      },
    });

    const manager = new DeferredToolManager(fixture.pi);
    manager.register();
    manager.sessionStart(fixture.sessionIdentity);
    for (const name of ["read", "grep", "find"]) {
      assert.ok(fixture.active().includes(name), `${name} is callable from the first request`);
    }

    const byName = new Map(fixture.definitions.map((definition) => [definition.name, definition]));
    const found = await byName.get("find")!.execute!("find-1", { pattern: "**/*.tf" });
    assert.deepEqual(
      String((found.content as Array<{ text: string }>)[0].text).split("\n").sort(),
      [
        join(root, "stack", "main.tf"),
        join(root, "stack", "modules", "vpc", "main.tf"),
        join(root, "stack", "variables.tf"),
      ].sort(),
    );
    const grepped = await byName.get("grep")!.execute!("grep-1", { pattern: "aws_vpc" });
    const grepText = String((grepped.content as Array<{ text: string }>)[0].text);
    assert.ok(grepText.includes(join(root, "stack", "modules", "vpc", "main.tf")));
    const body = await byName.get("read")!.execute!("read-1", { path: join(root, "stack", "modules", "vpc", "main.tf") });
    assert.match(String((body.content as Array<{ text: string }>)[0].text), /resource "aws_vpc" "main"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tool_search description tracks the stable discovery set across mode and permission changes only", async () => {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool("grep", "Search file contents for a pattern."));
  let registerCalls = 0;
  const originalRegister = fixture.pi.registerTool.bind(fixture.pi);
  fixture.pi.registerTool = (definition: RegisteredTool) => {
    if (definition.name === "tool_search") registerCalls++;
    return originalRegister(definition);
  };
  let mode: OperatingMode = "orchestrate";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();

  // Before a boundary is captured the description lists no names.
  const preStart = searchDescription(fixture);
  assert.doesNotMatch(preStart, /Authorized tool names:/);
  assert.equal(registerCalls, 1, "initial registration only");

  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  const writeMode = searchDescription(fixture);
  assert.match(writeMode, /Activate authorized tools\. If names are known, query only exact tool names/);
  // Discovery set = authorized minus baseline-loaded (read/bash/edit/write/
  // ApplyPatch/SubtasksStart) minus tool_search itself.
  assert.match(writeMode, /Authorized tool names: SubtasksAdd, SubtasksInspect, WebSearch./);
  assert.doesNotMatch(writeMode, /read, bash|tool_search\./);
  assert.equal(registerCalls, 2, "exactly one refresh after boundary capture");
  // Names only: no per-name purposes or schema text in the description.
  assert.doesNotMatch(writeMode, /Execute a shell command|Read file contents|parameters|properties/);

  // Activation must not change the description or startup guidance (byte-equal
  // stability; no needless prompt-cache invalidation) and only one refresh
  // happens despite the no-change reapply.
  const guidanceBefore = manager.startupGuidance() ?? "";
  await fixture.search()("activate", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"), "activation happened");
  assert.equal(searchDescription(fixture), writeMode, "description is byte-identical after activation");
  assert.equal(manager.startupGuidance(), guidanceBefore, "startup guidance is byte-identical after activation");
  assert.equal(registerCalls, 2);

  // The activated deferred tool REMAINS listed in both surfaces.
  assert.match(searchDescription(fixture), /WebSearch/);
  assert.match(manager.startupGuidance() ?? "", /"WebSearch" \(/);

  // An exact-name search of an already-active tool reports already-active —
  // activation state, never new permission or an inventory change.
  const already = await fixture.search()("already", { query: "WebSearch" });
  assert.equal((already.details as { outcome: string }).outcome, "already-active");
  assert.equal(searchDescription(fixture), writeMode);

  // A no-change reapply does not re-register.
  manager.reapply();
  assert.equal(registerCalls, 2);

  // Plan/research drops write-capable and execution-control names live.
  mode = "plan-research";
  manager.reapply();
  const researchMode = searchDescription(fixture);
  assert.match(researchMode, /Authorized tool names: SubtasksInspect, WebSearch./);
  assert.doesNotMatch(researchMode, /bash|edit|write|ApplyPatch|SubtasksStart|SubtasksAdd/);
  assert.doesNotMatch(researchMode, /disabled_private/);
  // The research guidance rebuilt from the switched permission boundary;
  // baseline-loaded grep stays excluded from the discovery inventory too.
  assert.match(manager.startupGuidance() ?? "", /"SubtasksInspect" \(/);
  assert.doesNotMatch(manager.startupGuidance() ?? "", /"write"|"bash"|"grep"|"read"/);

  // Switching back restores the write-mode baseline byte-for-byte.
  mode = "orchestrate";
  manager.reapply();
  assert.equal(searchDescription(fixture), writeMode);
  assert.equal(manager.startupGuidance(), guidanceBefore);

  // Late registrations join the live discovery set (#224): the description
  // lists them after reconciliation (a real boundary change), and the
  // activation state never alters the set in between.
  fixture.pi.registerTool(tool("late_private", "Registered after capture."));
  manager.reapply();
  assert.match(searchDescription(fixture), /late_private/, "reconcile adopts late registrations into the live discovery set");

  // Startup guidance keeps exactly one list: deferred discovery names with
  // compact purposes, never the description's comma-delimited raw list.
  const guidance = manager.startupGuidance() ?? "";
  assert.match(guidance, /"SubtasksAdd" \(/);
  assert.doesNotMatch(guidance, /Authorized tool names:/);
  assert.doesNotMatch(guidance, /"tool_search"|"read"|"bash"/);
});

test("deferred-disabled sessions render no redundant inventory and the description lists no names", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);

  // Everything authorized is baseline-loaded; logically no inventory remains.
  assert.equal(manager.startupGuidance(), undefined);
  assert.doesNotMatch(searchDescription(fixture), /Authorized tool names:/);
  // The promptSnippet must not promise a system-prompt inventory that is not
  // injected; the exact-name rule is preserved either way.
  const offSnippet = searchSnippet(fixture);
  assert.match(offSnippet, /No system-prompt inventory is provided/);
  assert.doesNotMatch(offSnippet, /Authorized names are listed in the system prompt/);
  assert.match(offSnippet, /Search only exact tool names when known/);

  // Re-enabling deferred mode is a legitimate boundary change: the stable
  // discovery set reappears without any activation event, and the snippet
  // restores the inventory claim with the exact-name rule intact.
  assert.equal(manager.setDeferredEnabled(true), true);
  assert.match(searchDescription(fixture), /Authorized tool names: SubtasksAdd, SubtasksInspect, WebSearch\./);
  assert.match(manager.startupGuidance() ?? "", /"SubtasksAdd" \(/);
  const onSnippet = searchSnippet(fixture);
  assert.match(onSnippet, /Authorized names are listed in the system prompt/);
  assert.doesNotMatch(onSnippet, /No system-prompt inventory/);
  assert.match(onSnippet, /only exact tool names when known, without descriptive words/);

  assert.equal(manager.setDeferredEnabled(false), true);
  assert.equal(manager.startupGuidance(), undefined);
  assert.doesNotMatch(searchDescription(fixture), /Authorized tool names:/);
  assert.equal(searchSnippet(fixture), offSnippet);
});

// --- #73 GitRead role visibility (top-level mode pin and durable worker catalogs)

const GIT_READ_DESCRIPTION = "Structured read-only Git history research on the current repository.";

function gitReadSearchFixture() {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool(GIT_READ_TOOL_NAME, GIT_READ_DESCRIPTION));
  return fixture;
}

test("GitRead is active from the first plan/research request and never a deferred target (#73)", async () => {
  const fixture = gitReadSearchFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "plan-research");
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}), true);

  // Active immediately even though deferred tools are enabled: the mode pin,
  // not search activation, owns it.
  assert.deepEqual(fixture.active(), ["read", "tool_search", GIT_READ_TOOL_NAME]);

  // Never disclosed as a deferred discovery target in either surface.
  assert.doesNotMatch(manager.startupGuidance() ?? "", /GitRead/);
  assert.doesNotMatch(searchDescription(fixture), /GitRead/);
  assert.doesNotMatch(searchSnippet(fixture), /GitRead/);

  // Exact and capability searches find it only as already active.
  const exact = await fixture.search()("id", { query: GIT_READ_TOOL_NAME });
  assert.equal(exact.isError, false);
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
  assert.match(JSON.stringify(exact), /already active/);
  const capability = await fixture.search()("id", { query: "git history" });
  assert.equal(capability.isError, false);
  assert.deepEqual((capability.details as { activated: string[] }).activated, []);
  assert.match(JSON.stringify(capability), /already active/);
});

test("GitRead is absent from the active set, inventory, and search outside plan/research (#73)", async () => {
  const fixture = gitReadSearchFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "execute");
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}), true);

  assert.deepEqual(
    fixture.active(),
    ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"],
  );
  assert.doesNotMatch(manager.startupGuidance() ?? "", /GitRead/);
  assert.doesNotMatch(searchDescription(fixture), /GitRead/);

  // Neither exact names nor capability terms may match or activate it.
  const exact = await fixture.search()("id", { query: GIT_READ_TOOL_NAME });
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
  assert.match(JSON.stringify(exact), /No authorized tools matched/);
  const capability = await fixture.search()("id", { query: "git history" });
  assert.deepEqual((capability.details as { activated: string[] }).activated, []);

  // A stale host-side activation is stripped on the next reassertion.
  fixture.pi.setActiveTools([...fixture.active(), GIT_READ_TOOL_NAME]);
  manager.reapply();
  assert.equal(fixture.active().includes(GIT_READ_TOOL_NAME), false);
});

test("GitRead visibility reasserts across plan/research and execute mode switches (#73)", async () => {
  const fixture = gitReadSearchFixture();
  let mode: OperatingMode = "plan-research";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}), true);
  assert.ok(fixture.active().includes(GIT_READ_TOOL_NAME));
  const planDescription = searchDescription(fixture);

  mode = "execute";
  manager.reapply();
  assert.equal(fixture.active().includes(GIT_READ_TOOL_NAME), false, "switching to execute removes it");
  const executeDescription = searchDescription(fixture);
  assert.doesNotMatch(executeDescription, /GitRead/);
  assert.doesNotMatch(manager.startupGuidance() ?? "", /GitRead/);

  mode = "plan-research";
  manager.reapply();
  assert.ok(fixture.active().includes(GIT_READ_TOOL_NAME), "switching back restores it");
  assert.equal(
    searchDescription(fixture),
    planDescription,
    "search description round-trips byte-for-byte",
  );
});

test("GitRead follows the operating mode with deferred tools off (#73)", async () => {
  const fixture = gitReadSearchFixture();
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}, undefined, false, false), true);
  // Full authorized set active outside plan/research — but the mode ceiling
  // still strips GitRead from the full-active desired set.
  assert.deepEqual(
    fixture.active(),
    ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "SubtasksAdd",
      "SubtasksInspect", "WebSearch", "tool_search"],
  );

  mode = "plan-research";
  manager.reapply();
  // The planning ceiling keeps only read-only names, and the mode pin adds
  // GitRead back in.
  assert.deepEqual(
    fixture.active(),
    ["read", "SubtasksInspect", "WebSearch", GIT_READ_TOOL_NAME, "tool_search"],
  );
});

test("a durable research catalog keeps GitRead active from the first request under the default role (#73)", async () => {
  const fixture = gitReadSearchFixture();
  // Conservative initial subset: read + GitRead are active up front; the rest
  // of the allowed ceiling stays deferred-discoverable.
  const catalog = createExecutorToolCatalog(
    ["read", "bash", "edit", "write", "ApplyPatch", GIT_READ_TOOL_NAME],
    ["read", GIT_READ_TOOL_NAME],
  );
  // The worker's default role is orchestrate, never plan/research; the durable
  // catalog alone must keep GitRead visible.
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}, catalog), true);

  assert.deepEqual(fixture.active(), ["read", GIT_READ_TOOL_NAME, "tool_search"]);
  // The deferred discovery set is the allowed ceiling minus the baseline;
  // GitRead is never listed as a discovery target.
  const guidance = manager.startupGuidance() ?? "";
  for (const name of ["ApplyPatch", "bash", "edit", "write"]) {
    assert.match(guidance, new RegExp(`\\"${name}\\"`));
  }
  assert.doesNotMatch(guidance, /GitRead/);
  assert.doesNotMatch(searchDescription(fixture), /GitRead/);
  const exact = await fixture.search()("id", { query: GIT_READ_TOOL_NAME });
  assert.equal(exact.isError, false);
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
  assert.match(JSON.stringify(exact), /already active/);

  manager.reapply();
  assert.ok(fixture.active().includes(GIT_READ_TOOL_NAME), "the default role never hides it");
});

test("an execute-kind durable catalog removes a registered GitRead from the worker active set (#73)", async () => {
  const fixture = gitReadSearchFixture();
  const catalog = createExecutorToolCatalog(
    ["read", "bash", "edit", "write", "ApplyPatch"],
    ["read", "bash", "edit", "write", "ApplyPatch"],
  );
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}, catalog), true);

  assert.deepEqual(
    fixture.active(),
    ["read", "bash", "edit", "write", "ApplyPatch", "tool_search"],
    "stripped at session_start despite registration",
  );
  assert.doesNotMatch(manager.startupGuidance() ?? "", /GitRead/);
  assert.doesNotMatch(searchDescription(fixture), /GitRead/);
  const exact = await fixture.search()("id", { query: GIT_READ_TOOL_NAME });
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
});

test("a worker catalog admitting GitRead only in the allowed ceiling fails closed (#73)", async () => {
  // The visibility rule keys on the initial subset, so a contradictory shape
  // (allowed without initial) is rejected at capture instead of making an
  // authorized tool silently unusable.
  const fixture = gitReadSearchFixture();
  const catalog = createExecutorToolCatalog(
    ["read", "bash", GIT_READ_TOOL_NAME],
    ["read"],
  );
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}, catalog), false, "contradictory catalog is rejected fail-closed");
  assert.equal(fixture.active().includes(GIT_READ_TOOL_NAME), false);
});

test("an explicit Pi launch allowlist excluding GitRead stays authoritative (#73)", async () => {
  // No GitRead registration at all models --tools/--exclude-tools removal.
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "plan-research");
  assert.equal(manager.register(), true);
  assert.equal(manager.sessionStart({}), true);

  assert.equal(fixture.active().includes(GIT_READ_TOOL_NAME), false);
  assert.doesNotMatch(searchDescription(fixture), /GitRead/);
  const exact = await fixture.search()("id", { query: GIT_READ_TOOL_NAME });
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
});

// --- #224 live catalog reconciliation, exposure-aware search, wrapper codemode default

test("registry removal reconciles live without restart and reappearance is re-adopted (#224)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"));

  // Registry-side removal (server shutdown/unregistration): authority,
  // discovery, and the declared set all reconcile on the next boundary.
  fixture.removeFromRegistry("WebSearch");
  manager.reapply();
  assert.equal(fixture.active().includes("WebSearch"), false, "no stale successful activation survives removal");
  assert.equal(manager.authorizedToolNames()?.includes("WebSearch"), false);
  const gone = await fixture.search()("gone", { query: "public web" });
  assert.deepEqual((gone.details as { activated: string[] }).activated, []);
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "removed names cannot claim activation");
  assert.equal(guidanceListsName(manager, "WebSearch"), false);

  // The same name reappearing in the registry is a re-permitted registration:
  // re-adopted into authority (inactive until search loads it).
  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources."));
  assert.ok(manager.authorizedToolNames()?.includes("WebSearch"), "reappearance is re-adopted into authority");
  const back = await fixture.search()("back", { query: "public web" });
  assert.deepEqual((back.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(manager.toolCallAllowed("WebSearch"));
});

test("hidden withdrawal and exposure restoration reconcile live (#224)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"));

  // Withdrawal via re-registration with hidden exposure flips the live entry
  // (names persist in the Pi registry; no unregistration event exists).
  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources.", { exposure: "hidden" }));
  manager.reapply();
  assert.equal(fixture.active().includes("WebSearch"), false, "withdrawal strips a previous activation");
  assert.equal(manager.authorizedToolNames()?.includes("WebSearch"), false);
  assert.equal(guidanceListsName(manager, "WebSearch"), false);
  assert.doesNotMatch(searchDescription(fixture), /WebSearch/);
  const withdrawnSearch = await fixture.search()("withdrawn", { query: "public web" });
  assert.deepEqual((withdrawnSearch.details as { activated: string[] }).activated, []);
  assert.equal(manager.toolCallAllowed("WebSearch"), false);
  assert.equal(manager.toolCallAllowed("WebSearch", true), false, "hidden is never script-callable");

  // Restoration replaces the registration with direct exposure again: the
  // withdrawn name is re-adopted and needs search loading once more.
  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources."));
  assert.ok(manager.authorizedToolNames()?.includes("WebSearch"), "restored exposure is re-adopted");
  const restored = await fixture.search()("restore", { query: "public web" });
  assert.deepEqual((restored.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch"));
});

test("configured worker ceilings never admit late registrations outside the catalog (#224)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read"],
  }), true);

  fixture.pi.registerTool(tool("late_worker_private", "Search a late private registry."));
  assert.ok(fixture.active().includes("late_worker_private"), "fixture models host auto-activation");
  manager.reapply();
  assert.equal(fixture.active().includes("late_worker_private"), false, "the frozen ceiling strips out-of-catalog registrations");
  assert.equal(manager.authorizedToolNames()?.includes("late_worker_private"), false, "the worker ceiling never expands");
  const denied = await fixture.search()("late", { query: "late private registry" });
  assert.deepEqual((denied.details as { activated: string[] }).activated, []);
  assert.equal(manager.toolCallAllowed("late_worker_private"), false);
  assert.equal(manager.toolCallAllowed("late_worker_private", true), false);
  assert.equal(guidanceListsName(manager, "late_worker_private"), false);
});

test("initially unavailable ceiling-only names are retained and become live when registered (#224)", async () => {
  // A durable ceiling names an MCP tool whose server has not connected at
  // capture: retained inside the immutable ceiling, invisible until the
  // registry provides it, then usable within the ceiling without re-capture.
  const fixture = hostFixture({ omit: ["WebSearch"] });
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read"],
  }), true, "registry-absent ceiling-only names do not reject the legitimate catalog");
  assert.deepEqual(manager.authorizedToolNames(), ["read", "WebSearch"], "the ceiling retains the unavailable name");
  assert.equal(fixture.active().includes("WebSearch"), false);
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "an unavailable tool is not callable");
  assert.equal(manager.toolCallAllowed("WebSearch", true), false);
  const early = await fixture.search()("early", { query: "public web" });
  assert.match(JSON.stringify(early), /No authorized tools matched/);

  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources."));
  const live = await fixture.search()("late-mcp", { query: "public web" });
  assert.deepEqual((live.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch"), "a live ceiling name is usable within the intersection");
  assert.deepEqual(manager.authorizedToolNames(), ["read", "WebSearch"], "the ceiling stays immutable on reconciliation");
});

test("an initial-active unavailable name still fails closed (broken bootstrap) (#224)", async () => {
  const fixture = hostFixture({ omit: ["WebSearch"] });
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read", "WebSearch"],
  }), false, "the startup-active contract cannot be synthesized from a missing registry entry");
  assert.equal(manager.authorizedToolNames(), undefined);
  assert.equal(fixture.active().includes("WebSearch"), false);
});

test("full-off worker retains pending native MCP slots but not ordinary startup failures (#224)", async () => {
  const pendingMcp = "mcp__async__echo";
  const hiddenMcp = "mcp__async__counter";
  const missingResources = "list_mcp_resources";
  const hiddenResourceTemplates = "list_mcp_resource_templates";
  const missingResourceRead = "read_mcp_resource";
  const nativeSlots = [pendingMcp, hiddenMcp, missingResources, hiddenResourceTemplates, missingResourceRead];
  const fixture = hostFixture({ omit: [pendingMcp, missingResources, missingResourceRead] });
  fixture.registerInactive(tool(hiddenMcp, "An MCP counter hidden at worker startup.", { exposure: "hidden" }));
  fixture.registerInactive(tool(hiddenResourceTemplates, "Native resource templates hidden at startup.", { exposure: "hidden" }));
  fixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run scripts that call session tools.", { exposure: "model-only" }));

  const allowedToolCatalog = ["read", "write", CODEMODE_TOOL_NAME, ...nativeSlots];
  const catalog = { allowedToolCatalog, initialActiveTools: [...allowedToolCatalog] };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, catalog, true), true,
    "the original full OFF catalog tolerates native slots absent or hidden during asynchronous MCP registration");
  assert.ok(fixture.active().includes("read"));
  assert.ok(fixture.active().includes("write"));
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "ordinary authorized model-only controls retain full-OFF activation");
  assert.ok(fixture.active().includes("tool_search"), "the mandatory loader remains active");
  for (const name of nativeSlots) {
    assert.ok(manager.authorizedToolNames()?.includes(name), `${name} remains inside the frozen catalog`);
    assert.equal(fixture.active().includes(name), false, `${name} is not synthesized from initial membership`);
    assert.equal(manager.toolCallAllowed(name), false, `${name} is unavailable until native metadata appears`);
    assert.equal(manager.toolCallAllowed(name, true), false);
    const search = await fixture.search()(`pending-${name}`, { query: name });
    assert.deepEqual((search.details as { matched: string[] }).matched, [], `${name} is not searchable while absent or hidden`);
  }

  fixture.registerInactive(tool(pendingMcp, "An asynchronously registered native echo.", { exposure: "deferred" }));
  fixture.registerInactive(tool(hiddenMcp, "The hidden MCP counter Pi later exposes.", { exposure: "codemode" }));
  fixture.registerInactive(tool(missingResources, "List native MCP resources."));
  fixture.registerInactive(tool(hiddenResourceTemplates, "List native MCP resource templates."));
  fixture.registerInactive(tool(missingResourceRead, "Read a native MCP resource."));
  manager.reapply();

  for (const name of [pendingMcp, hiddenMcp]) {
    assert.ok(manager.authorizedToolNames()?.includes(name), `${name} is still authorized by the unchanged ceiling`);
    assert.equal(fixture.active().includes(name), false, `${name} is not directly promoted on registration or restoration`);
    assert.equal(manager.toolCallAllowed(name), false);
    assert.equal(manager.toolCallAllowed(name, true), true, `${name} is callable through its native exposure`);
  }
  const nativeSearch = await fixture.search()("restored-native-slots", { query: `${pendingMcp} ${hiddenMcp}` });
  assert.deepEqual((nativeSearch.details as { activated: string[] }).activated, [hiddenMcp, pendingMcp]);
  assert.ok(fixture.active().includes(pendingMcp), "the loader declares the restored deferred-exposure slot");
  assert.ok(fixture.active().includes(hiddenMcp), "the loader declares the restored codemode-exposure slot");
  manager.reapply();
  assert.ok(fixture.active().includes(pendingMcp), "the loader activation survives reapply inside the frozen ceiling");
  assert.equal(manager.toolCallAllowed(pendingMcp), true);

  for (const name of [missingResources, hiddenResourceTemplates, missingResourceRead]) {
    assert.ok(fixture.active().includes(name), `${name} becomes normally available inside the full OFF catalog`);
    assert.equal(manager.toolCallAllowed(name), true);
  }

  const missingOrdinaryFixture = hostFixture({ omit: ["WebSearch"] });
  const missingOrdinaryManager = new DeferredToolManager(missingOrdinaryFixture.pi);
  missingOrdinaryManager.register();
  assert.equal(missingOrdinaryManager.sessionStart(missingOrdinaryFixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read", "WebSearch"],
  }, true), false, "the native slot exception does not weaken ordinary missing-tool validation");

  const hiddenOrdinaryFixture = hostFixture();
  hiddenOrdinaryFixture.registerInactive(tool("WebSearch", "A normal tool hidden by Pi.", { exposure: "hidden" }));
  const hiddenOrdinaryManager = new DeferredToolManager(hiddenOrdinaryFixture.pi);
  hiddenOrdinaryManager.register();
  assert.equal(hiddenOrdinaryManager.sessionStart(hiddenOrdinaryFixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read", "WebSearch"],
  }, true), false, "the native slot exception does not weaken ordinary hidden-tool validation");
});

test("search activates authorized native codemode/deferred exposures directly (#279)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  fixture.registerInactive(tool("DeferredRunner", "Run a deferred deferred-capable operation.", { exposure: "deferred" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // Registry-present native-callable tools are authorized without activation
  // and listed in the deferred discovery surface.
  assert.ok(manager.authorizedToolNames()?.includes("mcp__docs__search"));
  assert.ok(manager.authorizedToolNames()?.includes("DeferredRunner"));
  assert.equal(fixture.active().includes("mcp__docs__search"), false);
  assert.ok(guidanceListsName(manager, "mcp__docs__search"));
  assert.ok(guidanceListsName(manager, "DeferredRunner"));

  const native = await fixture.search()("native", { query: "mcp__docs__search DeferredRunner" });
  const details = native.details as { matched: string[]; activated: string[]; alreadyActive: string[]; outcome: string };
  assert.equal(native.isError, false);
  assert.deepEqual(details.matched, ["DeferredRunner", "mcp__docs__search"]);
  assert.deepEqual(details.activated, ["DeferredRunner", "mcp__docs__search"]);
  assert.deepEqual(details.alreadyActive, []);
  assert.equal(details.outcome, "activated");
  const text = String((native.content as Array<{ text: string }>)[0]?.text);
  assert.match(text, /Activated:/, "authorized native exposures are activated by the loader");
  assert.match(text, /tool_search did not perform the operation/);
  assert.ok(fixture.active().includes("mcp__docs__search"), "the codemode-exposure tool is declared for the next call");
  assert.ok(fixture.active().includes("DeferredRunner"));

  // Script callability while inactive was already available; after activation
  // the tools are directly callable as well.
  assert.equal(manager.toolCallAllowed("mcp__docs__search"), true);
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true));
  assert.equal(manager.toolCallAllowed("DeferredRunner"), true);
  assert.ok(manager.toolCallAllowed("DeferredRunner", true));

  // Mixed query: the direct match activates, the previously activated native
  // match is reported as already active.
  const mixed = await fixture.search()("mixed", { query: "WebSearch mcp__docs__search" });
  const mixedDetails = mixed.details as { activated: string[]; alreadyActive: string[] };
  assert.deepEqual(mixedDetails.activated, ["WebSearch"]);
  assert.deepEqual(mixedDetails.alreadyActive, ["mcp__docs__search"]);
  assert.equal(fixture.active().includes("WebSearch"), true);
  assert.equal(fixture.active().includes("mcp__docs__search"), true);

  // The renderer keeps the activated outcome truthful in both arms.
  const card = fixture.definitions.find((definition) => definition.name === DEFERRED_TOOL_SEARCH_NAME)!;
  const renderCard = (expanded: boolean) => renderSearchCards(card!, native, expanded);
  assert.equal(renderCard(false), 'tool_search \u00b7 "mcp__docs__search DeferredRunner" \u00b7 activated DeferredRunner, mcp__docs__search');
  const expanded = renderCard(true);
  assert.ok(expanded.includes("Newly activated:"));
  assert.ok(expanded.includes("No discovered tool operation was executed by this search."));
});

test("deferred-off keeps native exposures undeclared by default but search activates them (#279)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  fixture.registerInactive(tool("DeferredRunner", "Run a native deferred operation.", { exposure: "deferred" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);
  assert.ok(fixture.active().includes("WebSearch"), "ordinary permitted tools remain fully active");
  assert.equal(fixture.active().includes("mcp__docs__search"), false, "native codemode exposure stays script-only by default");
  assert.equal(fixture.active().includes("DeferredRunner"), false, "native deferred exposure stays script-only by default");
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true));
  assert.ok(manager.toolCallAllowed("DeferredRunner", true));

  const result = await fixture.search()("native-full-set", {
    query: "mcp__docs__search DeferredRunner",
  });
  const details = result.details as {
    activated: string[];
    alreadyActive: string[];
  };
  assert.deepEqual(details.activated, ["DeferredRunner", "mcp__docs__search"]);
  assert.deepEqual(details.alreadyActive, []);
  assert.ok(fixture.active().includes("mcp__docs__search"), "the loader declares the codemode-exposure tool");
  assert.ok(fixture.active().includes("DeferredRunner"));
  manager.reapply();
  assert.ok(fixture.active().includes("mcp__docs__search"), "the loader activation persists across reapply");
  assert.ok(fixture.active().includes("DeferredRunner"));
});

test("external declarations of native exposures are stripped; loader activations survive reapply (#279)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.equal(fixture.active().includes("mcp__docs__search"), false);

  // A non-loader activation of a native-callable exposure is not adopted:
  // the loader is the sole declaration path for these tools, and the next
  // managed write strips it. Script callability is unaffected.
  fixture.pi.setActiveTools([...fixture.active(), "mcp__docs__search"]);
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true));
  manager.reapply();
  assert.equal(fixture.active().includes("mcp__docs__search"), false, "the managed write strips the external declaration");
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true), "script callability is preserved");

  // A loader activation of the same tool survives reapply while authorized.
  const loaded = await fixture.search()("activate-via-loader", { query: "mcp__docs__search" });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, ["mcp__docs__search"]);
  manager.reapply();
  assert.ok(fixture.active().includes("mcp__docs__search"), "the loader activation persists inside live authority");
  assert.ok(manager.toolCallAllowed("mcp__docs__search"));

  fixture.removeFromRegistry("mcp__docs__search");
  manager.reapply();
  assert.equal(fixture.active().includes("mcp__docs__search"), false, "withdrawal removes the loader declaration");
  assert.equal(manager.toolCallAllowed("mcp__docs__search"), false);
});

test("direct-to-native exposure change is not re-declared without a search (#279)", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__search";
  // Pi activates direct-exposure tools on registration, so the launch-active
  // capture authorizes them; deferred-off then declares them in its full base.
  fixture.pi.registerTool(tool(name, "Search remote docs entries.", { exposure: "direct" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);
  assert.ok(fixture.active().includes(name), "deferred-off declares the direct-exposure tool automatically");

  // A supported live exposure change re-registers the tool with a
  // native-callable exposure; Pi's own declaration policy no longer covers it.
  // The next managed write must not restore the removed declaration.
  fixture.pi.registerTool(tool(name, "Search remote docs entries.", { exposure: "codemode" }));
  manager.setDeferredEnabled(false);
  assert.equal(fixture.active().includes(name), false,
    "the auto-declaration is not restored once the exposure becomes native-callable");
  assert.ok(manager.toolCallAllowed(name, true), "native script callability is unaffected by the strip");

  // Only an explicit tool_search activation re-declares it, and that
  // selection then survives subsequent managed writes.
  const loaded = await fixture.search()("redeclare-after-exposure-change", { query: name });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [name]);
  manager.setDeferredEnabled(false);
  assert.ok(fixture.active().includes(name), "the loader selection survives subsequent managed writes");
});

test("ordinary search activations reset on deferred toggles while native selections persist (#279)", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__search";
  fixture.registerInactive(tool(name, "Search remote docs entries.", { exposure: "codemode" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  await fixture.search()("load-ordinary", { query: "WebSearch" });
  assert.ok(fixture.active().includes("WebSearch"));
  await fixture.search()("load-native", { query: name });
  assert.ok(fixture.active().includes(name));

  // OFF: the full authorized base rejoins; both stay declared.
  assert.equal(manager.setDeferredEnabled(false), true);
  assert.ok(fixture.active().includes("WebSearch"), "deferred-off rejoins the ordinary tool through its base");
  assert.ok(fixture.active().includes(name), "the native loader selection survives OFF");

  // ON: the conservative baseline returns; the ordinary activation is demoted
  // back to discovery while the explicit native selection persists.
  assert.equal(manager.setDeferredEnabled(true), true);
  assert.equal(fixture.active().includes("WebSearch"), false, "switching on restores the conservative subset");
  assert.ok(fixture.active().includes(name), "the native loader selection survives ON");

  // The demoted ordinary tool is re-discoverable and re-activatable.
  const reloaded = await fixture.search()("reload-ordinary", { query: "WebSearch" });
  assert.deepEqual((reloaded.details as { activated: string[] }).activated, ["WebSearch"]);
});

test("loader activations respect worker startup subsets and survive deferred resets (#279)", async () => {
  for (const exposure of ["codemode", "deferred"]) {
    const fixture = hostFixture();
    const name = "mcp__docs__search";
    fixture.registerInactive(tool(name, "Search remote docs.", { exposure }));
    const manager = new DeferredToolManager(fixture.pi);
    manager.register();
    assert.equal(manager.sessionStart(fixture.sessionIdentity, {
      allowedToolCatalog: ["read", name],
      initialActiveTools: ["read"],
    }, true), true);
    assert.deepEqual(fixture.active(), ["read", "tool_search"]);
    assert.equal(manager.toolCallAllowed(name), false);
    assert.equal(manager.toolCallAllowed(name, true), true);

    const loaded = await fixture.search()("load-worker-native", { query: name });
    assert.deepEqual((loaded.details as { activated: string[] }).activated, [name]);
    assert.ok(fixture.active().includes(name), "the loader declares the authorized native exposure");
    manager.reapply();
    assert.ok(fixture.active().includes(name), "the activation survives reapply");

    assert.equal(manager.setDeferredEnabled(false), true);
    assert.ok(fixture.active().includes(name), "the loader declaration survives deferred-off");
    assert.equal(manager.setDeferredEnabled(true), true);
    assert.deepEqual(fixture.active(), ["read", "tool_search", name], "the loader declaration survives a deferred-mode transition");
    assert.equal(manager.toolCallAllowed(name), true, "the declared native tool remains directly available");
    assert.equal(manager.toolCallAllowed(name, true), true);
  }
});

test("deferred-off keeps native callees undeclared across toggles and late registrations (#224)", async () => {
  const fixture = hostFixture();
  const nativeCode = "mcp__docs__search";
  const nativeDeferred = "mcp__docs__load";
  const hidden = "mcp__private__hidden";
  fixture.registerInactive(tool(nativeCode, "Search remote docs entries.", { exposure: "codemode" }));
  fixture.registerInactive(tool(nativeDeferred, "Load a deferred remote document.", { exposure: "deferred" }));
  fixture.registerInactive(tool(hidden, "A hidden remote entry.", { exposure: "hidden" }));
  fixture.registerInactive(tool(CODEMODE_TOOL_NAME, "Run scripts that call session tools.", { exposure: "model-only" }));

  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);
  assert.ok(fixture.active().includes("write"), "ordinary permitted tools use the normal full-active loadout");
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "root codemode is an ordinary model-only tool in deferred-off mode");
  for (const name of [nativeCode, nativeDeferred, hidden]) assert.equal(fixture.active().includes(name), false);
  assert.equal(manager.toolCallAllowed(nativeCode), false);
  assert.equal(manager.toolCallAllowed(nativeDeferred), false);
  assert.ok(manager.toolCallAllowed(nativeCode, true), "native codemode exposure remains callable from scripts");
  assert.ok(manager.toolCallAllowed(nativeDeferred, true));
  assert.equal(manager.toolCallAllowed(hidden, true), false);

  fixture.registerInactive(tool("mcp__late__search", "A late native search tool.", { exposure: "deferred" }));
  manager.reapply();
  manager.reapply();
  assert.ok(manager.authorizedToolNames()?.includes("mcp__late__search"));
  assert.equal(fixture.active().includes("mcp__late__search"), false, "late native registration stays undeclared");
  assert.ok(manager.toolCallAllowed("mcp__late__search", true));

  const hiddenSearch = await fixture.search()("search-hidden", { query: hidden });
  const disabledSearch = await fixture.search()("search-disabled", { query: "disabled_private" });
  assert.deepEqual((hiddenSearch.details as { matched: string[] }).matched, []);
  assert.deepEqual((disabledSearch.details as { matched: string[] }).matched, []);
  assert.equal(manager.authorizedToolNames()?.includes(hidden), false);
  assert.equal(manager.authorizedToolNames()?.includes("disabled_private"), false);

  assert.equal(manager.setDeferredEnabled(true), true);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "deferred-on keeps authorized codemode in the ordinary baseline (#724)");
  for (const name of [nativeCode, nativeDeferred, "mcp__late__search"]) assert.equal(fixture.active().includes(name), false);
  const codeLoad = await fixture.search()("load-root-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((codeLoad.details as { activated: string[] }).activated, [], "the baseline needs no activation step");
  assert.deepEqual((codeLoad.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME));

  // In deferred-on mode the loader also activates authorized native callees.
  const nativeLoad = await fixture.search()("load-native-on", { query: nativeCode });
  assert.deepEqual((nativeLoad.details as { activated: string[] }).activated, [nativeCode]);
  assert.ok(fixture.active().includes(nativeCode), "the loader declares the codemode-exposure callee");
  manager.reapply();
  assert.ok(fixture.active().includes(nativeCode), "the activation survives reapply in deferred-on mode");

  assert.equal(manager.setDeferredEnabled(false), true);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "deferred-off restores ordinary model-only codemode");
  assert.ok(fixture.active().includes(nativeCode), "the loader activation survives the deferred-off transition");
  for (const name of [nativeDeferred, "mcp__late__search"]) assert.equal(fixture.active().includes(name), false);
});

test("loader activations survive managed writes and reload only within a frozen worker ceiling (#279)", async () => {
  const fixture = hostFixture();
  const allowedNative = "mcp__docs__search";
  const outsideNative = "mcp__private__search";
  fixture.registerInactive(tool(allowedNative, "Search remote docs entries.", { exposure: "deferred" }));
  fixture.registerInactive(tool(outsideNative, "Search outside the worker ceiling.", { exposure: "codemode" }));

  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  const catalog = {
    allowedToolCatalog: ["read", allowedNative],
    initialActiveTools: ["read"],
  };
  assert.equal(manager.sessionStart(fixture.sessionIdentity, catalog, true, false), true,
    "native deferred callees may remain undeclared inside the immutable ceiling");
  assert.deepEqual(fixture.active(), ["read", "tool_search"]);
  assert.equal(manager.toolCallAllowed(allowedNative), false);
  assert.ok(manager.toolCallAllowed(allowedNative, true));
  assert.equal(manager.toolCallAllowed(outsideNative, true), false);

  // The loader declares the in-ceiling native callee; an out-of-ceiling name
  // is never matched or declared.
  const loaded = await fixture.search()("load-in-ceiling", { query: allowedNative });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [allowedNative]);
  assert.ok(fixture.active().includes(allowedNative));
  const outside = await fixture.search()("load-outside", { query: outsideNative });
  assert.deepEqual((outside.details as { matched: string[] }).matched, [], "the frozen ceiling withholds the out-of-ceiling name from discovery");
  assert.equal(fixture.active().includes(outsideNative), false);

  manager.reapply();
  assert.ok(fixture.active().includes(allowedNative), "the loader activation survives reapplication");

  const reloaded = new DeferredToolManager(fixture.pi);
  reloaded.register();
  assert.equal(reloaded.sessionStart(fixture.sessionIdentity, catalog, true, false), true);
  assert.equal(fixture.active().includes(outsideNative), false, "the native CLI/worker ceiling remains authoritative");
  assert.deepEqual(reloaded.authorizedToolNames(), ["read", allowedNative]);

  // A full extension reload re-establishes the base set: the in-ceiling
  // callee is authorized again but requires a fresh loader activation.
  assert.equal(fixture.active().includes(allowedNative), false, "reload does not resurrect a prior incarnation's selection");
  const reloadedSearch = await fixture.search()("load-after-reload", { query: allowedNative });
  assert.deepEqual((reloadedSearch.details as { activated: string[] }).activated, [allowedNative]);

  fixture.removeFromRegistry(allowedNative);
  reloaded.reapply();
  assert.equal(fixture.active().includes(allowedNative), false, "withdrawal removes the loader declaration");
  assert.equal(reloaded.toolCallAllowed(allowedNative), false);
});

test("late registrations join discovery and activate through the loader (#279)", async () => {
  const lateFixture = hostFixture();
  const lateNative = "mcp__late__deferred";
  const lateManager = new DeferredToolManager(lateFixture.pi);
  lateManager.register();
  assert.equal(lateManager.sessionStart(lateFixture.sessionIdentity, undefined, false, false), true);

  lateFixture.registerInactive(tool(lateNative, "A newly registered native MCP tool.", { exposure: "deferred" }));
  lateManager.reapply();
  assert.equal(lateFixture.active().includes(lateNative), false, "late inactive registration is not auto-promoted");
  assert.ok(lateManager.authorizedToolNames()?.includes(lateNative), "the late registration joins dynamic authority");

  const loaded = await lateFixture.search()("load-late", { query: lateNative });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [lateNative]);
  lateManager.reapply();
  assert.equal(lateFixture.active().includes(lateNative), true, "the loader activation after registration survives reapply");
  assert.equal(lateManager.toolCallAllowed(lateNative), true);

  const restoredFixture = hostFixture();
  const pendingNative = "mcp__restored__pending";
  // The name is absent while the MCP server is down; an external pending
  // entry for it must not become a managed declaration.
  restoredFixture.pi.setActiveTools([...restoredFixture.active(), pendingNative]);
  const restoredManager = new DeferredToolManager(restoredFixture.pi);
  restoredManager.register();
  assert.equal(restoredManager.sessionStart(restoredFixture.sessionIdentity, undefined, false, false), true);
  assert.equal(restoredFixture.active().includes(pendingNative), false, "unavailable pending names stay out of managed live tools");

  restoredFixture.registerInactive(tool(pendingNative, "A restored native MCP tool.", { exposure: "codemode" }));
  restoredManager.reapply();
  assert.equal(restoredFixture.active().includes(pendingNative), false, "restoration alone does not declare the pending name");
  const restoredSearch = await restoredFixture.search()("load-restored", { query: pendingNative });
  assert.deepEqual((restoredSearch.details as { activated: string[] }).activated, [pendingNative]);
  assert.equal(restoredManager.toolCallAllowed(pendingNative), true);
});

test("the managed loader is always gate-written; external writes cannot control it (#279)", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, undefined, false, false), true, "top-level session captures successfully");
  assert.ok(fixture.active().includes("tool_search"), "the loader is part of the managed set from startup");
  assert.equal(manager.toolCallAllowed("tool_search"), true);

  // An external deselection cannot disable the loader: the next managed write
  // reasserts it, and an external activation of other names is not adopted.
  fixture.pi.setActiveTools(fixture.active().filter((name) => name !== "tool_search"));
  manager.reapply();
  assert.ok(fixture.active().includes("tool_search"), "the managed write restores the loader");

  // A durable worker catalog can never carry the loader: it is added outside
  // the capability catalog by the wrapper, and a catalog naming it fails closed.
  const workerFixture = hostFixture();
  const workerManager = new DeferredToolManager(workerFixture.pi);
  workerManager.register();
  const ceiling = { allowedToolCatalog: ["read", "tool_search"], initialActiveTools: ["read"] };
  assert.equal(workerManager.sessionStart(workerFixture.sessionIdentity, ceiling, true, false), false,
    "a catalog naming the loader fails closed");

  // And an external write cannot widen a frozen worker ceiling either.
  const restrictedFixture = hostFixture();
  const restrictedManager = new DeferredToolManager(restrictedFixture.pi);
  restrictedManager.register();
  const restrictedCeiling = { allowedToolCatalog: ["read"], initialActiveTools: ["read"] };
  assert.equal(restrictedManager.sessionStart(restrictedFixture.sessionIdentity, restrictedCeiling, true, false), true,
    "restricted worker startup accepts its narrow ceiling");
  restrictedFixture.pi.setActiveTools([...restrictedFixture.active(), "WebSearch"]);
  restrictedManager.reapply();
  assert.equal(restrictedFixture.active().includes("WebSearch"), false, "an external choice cannot widen a frozen worker ceiling");
  assert.equal(restrictedManager.authorizedToolNames()?.includes("WebSearch"), false);
  assert.equal(restrictedManager.toolCallAllowed("WebSearch"), false);
});

test("loader activations are revoked by withdrawal and restored only by search (#279)", async () => {
  const fixture = hostFixture();
  const nativeCallee = "mcp__docs__reselect_after_query";
  fixture.registerInactive(tool(nativeCallee, "A Pi-native MCP callee.", { exposure: "deferred" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const loaded = await fixture.search()("load-callee", { query: nativeCallee });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [nativeCallee]);
  assert.ok(fixture.active().includes(nativeCallee), "the loader declares the authorized callee");
  assert.equal(manager.toolCallAllowed(nativeCallee), true);

  fixture.registerInactive(tool(nativeCallee, "Withdrawn callee.", { exposure: "hidden" }));
  manager.reapply();
  assert.equal(fixture.active().includes(nativeCallee), false, "withdrawal removes the declaration");
  assert.equal(manager.toolCallAllowed(nativeCallee), false);

  fixture.registerInactive(tool(nativeCallee, "Restored callee.", { exposure: "deferred" }));
  manager.reapply();
  assert.equal(fixture.active().includes(nativeCallee), false, "restoration alone does not redeclare it");
  const reloaded = await fixture.search()("reload-callee", { query: nativeCallee });
  assert.deepEqual((reloaded.details as { activated: string[] }).activated, [nativeCallee]);
  assert.equal(manager.toolCallAllowed(nativeCallee), true, "the re-activation remains directly callable");
});

test("loader retention is pruned by withdrawal and never resurrected without search (#279)", async () => {
  for (const frozen of [false, true]) {
    const fixture = hostFixture();
    const nativeCallee = "mcp__docs__restored_selection";
    fixture.registerInactive(tool(nativeCallee, "Native callee.", { exposure: "deferred" }));
    const manager = new DeferredToolManager(fixture.pi);
    manager.register();
    const catalog = frozen
      ? { allowedToolCatalog: ["read", nativeCallee], initialActiveTools: ["read"] }
      : undefined;
    assert.equal(manager.sessionStart(fixture.sessionIdentity, catalog, frozen, false), true);

    const loaded = await fixture.search()("load-selection", { query: nativeCallee });
    assert.deepEqual((loaded.details as { activated: string[] }).activated, [nativeCallee]);
    assert.ok(fixture.active().includes(nativeCallee));

    fixture.registerInactive(tool(nativeCallee, "Withdrawn callee.", { exposure: "hidden" }));
    const writes = fixture.setCalls.length;
    manager.authorizedToolNames();
    assert.equal(manager.toolCallAllowed(nativeCallee, true), false);
    assert.equal(fixture.setCalls.length, writes, "withdrawal was observed without a managed write");

    fixture.registerInactive(tool(nativeCallee, "Restored callee.", { exposure: "deferred" }));
    manager.reapply();
    assert.equal(fixture.active().includes(nativeCallee), false, "restoration alone does not declare it");
    const reloaded = await fixture.search()("restore-selection", { query: nativeCallee });
    assert.deepEqual((reloaded.details as { activated: string[] }).activated, [nativeCallee]);
    assert.ok(fixture.active().includes(nativeCallee), "the loader re-activation survives reconciliation");
    assert.equal(manager.toolCallAllowed(nativeCallee), true);
  }
});

test("dynamic host adopts a canonical native MCP name on hidden-to-visible exposure (#224)", async () => {
  const fixture = hostFixture();
  const hiddenNative = "mcp__restricted__hidden_then_deferred";
  fixture.registerInactive(tool(hiddenNative, "A native tool hidden by Pi at capture.", { exposure: "hidden" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.equal(manager.authorizedToolNames()?.includes(hiddenNative), false);
  assert.equal(manager.toolCallAllowed(hiddenNative, true), false);
  const beforeExposure = await fixture.search()("hidden-native", { query: hiddenNative });
  assert.deepEqual((beforeExposure.details as { matched: string[] }).matched, []);

  // Model Pi explicitly changing this canonical MCP tool from hidden to a
  // permitted native exposure without selecting it as a direct model tool.
  fixture.registerInactive(tool(hiddenNative, "Pi now permits this native tool.", { exposure: "deferred" }));
  manager.reapply();
  assert.ok(manager.authorizedToolNames()?.includes(hiddenNative), "the visible native exposure is a dynamic permission transition");
  assert.equal(fixture.active().includes(hiddenNative), false, "exposure permission does not synthesize a direct declaration");
  assert.equal(manager.toolCallAllowed(hiddenNative), false);
  assert.equal(manager.toolCallAllowed(hiddenNative, true), true, "the restored native exposure is callable from the permitted nested channel");
  const afterExposure = await fixture.search()("visible-native", { query: hiddenNative });
  assert.deepEqual((afterExposure.details as { activated: string[] }).activated, [hiddenNative]);
  assert.ok(fixture.active().includes(hiddenNative), "the loader declares the newly visible native exposure");
});

test("first recovered registry snapshot can establish a hidden native MCP transition marker (#224)", () => {
  const fixture = hostFixture();
  const hiddenNative = "mcp__restricted__hidden_after_outage";
  fixture.registerInactive(tool(hiddenNative, "Native tool hidden in the first readable snapshot.", { exposure: "hidden" }));
  const healthyGetAllTools = fixture.pi.getAllTools;
  fixture.pi.getAllTools = () => { throw new Error("registry unavailable during capture"); };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true, "an unreadable registry retains the dynamic boundary fail-closed");
  assert.equal(manager.authorizedToolNames()?.includes(hiddenNative), false);

  fixture.pi.getAllTools = healthyGetAllTools;
  manager.reapply();
  assert.equal(manager.authorizedToolNames()?.includes(hiddenNative), false, "the first readable hidden snapshot only establishes the baseline");
  fixture.registerInactive(tool(hiddenNative, "Pi now permits the native tool.", { exposure: "deferred" }));
  manager.reapply();
  assert.ok(manager.authorizedToolNames()?.includes(hiddenNative), "the subsequent explicit visible exposure is adopted");
  assert.equal(fixture.active().includes(hiddenNative), false, "transition authorization does not select a direct declaration");
  assert.equal(manager.toolCallAllowed(hiddenNative, true), true);
});

test("wrapper codemode default authorizes discoverable codemode without activation (#224)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts that call the session's tools.", { exposure: "model-only" }));
  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // #724: an authorized registered codemode is an ordinary baseline tool —
  // active from the first request, so it is not part of the deferred
  // discovery inventory and needs no activation step.
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "the conservative baseline preloads it");
  assert.ok(fixture.active().includes("write"), "the conservative base is unchanged");
  assert.ok(manager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "the wrapper default authorizes registry-permitted codemode");
  assert.equal(guidanceListsName(manager, CODEMODE_TOOL_NAME), false, "baseline tools stay out of the deferred inventory");
  assert.match(searchDescription(fixture), /Authorized tool names: SubtasksAdd, SubtasksInspect, WebSearch\./);
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME), "the preloaded baseline name is callable");

  const load = await fixture.search()("codemode-load", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((load.details as { activated: string[] }).activated, [], "no activation step is required");
  assert.deepEqual((load.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME));
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME), "preloaded codemode is callable in write modes");

  // The search-activated declaration persists across managed writes.
  manager.reapply();
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME));
});

test("#421 a late codemode registration is a deferred candidate and a stale declaration grants nothing", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  fixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts.", { exposure: "model-only" }));
  manager.reapply();
  assert.ok(manager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "registry presence admits codemode");
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "the rebuilt live baseline preloads a late registration (#724)");
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME), "the preloaded name is callable");
  const search = await fixture.search()("late-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((search.details as { activated: string[] }).activated, [], "the baseline needs no activation step");
  assert.deepEqual((search.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);

  // A stale declaration (Pi still reports codemode active, e.g. restored from
  // a transcript) cannot keep authority once the registry withdraws it.
  fixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts.", { exposure: "hidden" }));
  fixture.pi.setActiveTools([...fixture.active(), CODEMODE_TOOL_NAME]);
  manager.reapply();
  assert.equal(manager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), false);
  assert.equal(fixture.active().includes(CODEMODE_TOOL_NAME), false);
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME), false);
});
test("an already-active codemode stays captured as usual regardless of the wrapper flag (#224)", async () => {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts that call the session's tools.", { exposure: "model-only" }));
  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // Authoritative capture: a launch-active codemode is authorized like any
  // other launch-active tool, and the conservative baseline carries it like
  // `edit` or `read` (#724) — no tool_search step, wrapper flag or not.
  assert.ok(manager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "launch-active codemode is captured as usual");
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "the conservative base includes codemode like every other baseline tool");
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME), "the preloaded name is callable without a search step");

  const loaded = await fixture.search()("load", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [], "no activation step is required");
  assert.deepEqual((loaded.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME));
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME));
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME, true), false, "model-only codemode is never script-callable");
  const second = await fixture.search()("second", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((second.details as { activated: string[] }).activated, []);
  assert.deepEqual((second.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
});

test("manual-session codemode authority recovers after withdrawal with deferred tools on or off (#224)", async () => {
  const deferredFixture = hostFixture();
  const codemode = tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts.", { exposure: "model-only" });
  deferredFixture.pi.registerTool(codemode);
  const deferredManager = new DeferredToolManager(deferredFixture.pi, () => "orchestrate");
  deferredManager.register();
  deferredManager.sessionStart(deferredFixture.sessionIdentity, undefined, false, true);
  assert.ok(deferredManager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "launch-active codemode is captured without wrapper default");
  assert.ok(deferredFixture.active().includes(CODEMODE_TOOL_NAME), "deferred-on startup preloads the baseline name (#724)");

  deferredFixture.removeFromRegistry(CODEMODE_TOOL_NAME);
  deferredManager.reapply();
  assert.equal(deferredManager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), false);
  deferredFixture.pi.registerTool(codemode);
  deferredManager.reapply();
  assert.ok(deferredManager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "withdrawn launch authority is re-adopted");
  assert.ok(deferredFixture.active().includes(CODEMODE_TOOL_NAME), "the rebuilt baseline re-admits the re-registered name (#724)");
  const loaded = await deferredFixture.search()("manual-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [], "the baseline needs no activation step");
  assert.deepEqual((loaded.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(deferredManager.toolCallAllowed(CODEMODE_TOOL_NAME));

  const fullFixture = hostFixture();
  fullFixture.pi.registerTool(codemode);
  const fullManager = new DeferredToolManager(fullFixture.pi, () => "orchestrate");
  fullManager.register();
  fullManager.sessionStart(fullFixture.sessionIdentity, undefined, false, false);
  assert.ok(fullFixture.active().includes(CODEMODE_TOOL_NAME));
  const healthyGetAllTools = fullFixture.pi.getAllTools;
  fullFixture.pi.getAllTools = () => [];
  fullManager.reapply();
  assert.equal(fullManager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), false);
  fullFixture.pi.getAllTools = healthyGetAllTools;
  fullManager.reapply();
  assert.ok(fullManager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "empty-read recovery restores captured codemode authority");
  assert.ok(fullFixture.active().includes(CODEMODE_TOOL_NAME), "deferred-off restores the ordinary full authorized set");
  assert.ok(fullManager.toolCallAllowed(CODEMODE_TOOL_NAME));
});

test("the captured wrapper default intent survives reload and later codemode registration (#224)", async () => {
  // Capture with the wrapper default while codemode is not in the launch
  // registry; a constructor false on reload must never erase the intent.
  const fixture = hostFixture();
  const first = new DeferredToolManager(fixture.pi, () => "orchestrate");
  first.register();
  first.sessionStart(fixture.sessionIdentity);
  assert.equal(first.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), false, "nothing to authorize while the registry lacks it");

  fixture.registerInactive(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts that call the session's tools.", { exposure: "model-only" }));
  const reloaded = new DeferredToolManager(fixture.pi, () => "orchestrate");
  reloaded.register();
  reloaded.sessionStart(fixture.sessionIdentity);
  assert.ok(reloaded.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), "the retained wrapper intent authorizes the later registration");
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "the rebuilt baseline preloads the later registration (#724)");
  const load = await fixture.search()("late-load", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((load.details as { activated: string[] }).activated, [], "the baseline needs no activation step");
  assert.deepEqual((load.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(reloaded.toolCallAllowed(CODEMODE_TOOL_NAME));
});

test("an explicit codemode registry restriction defeats the wrapper default (#224)", async () => {
  // --tools/--no-tools removed the name from the registry: the manager never
  // re-registers a builtin or forces an absent name into authority.
  const fixture = hostFixture({ omit: [CODEMODE_TOOL_NAME] });
  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  assert.equal(manager.authorizedToolNames()?.includes(CODEMODE_TOOL_NAME), false);
  assert.equal(fixture.active().includes(CODEMODE_TOOL_NAME), false);
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME), false);
  const search = await fixture.search()("restricted", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((search.details as { activated: string[] }).activated, []);
  assert.equal(guidanceListsName(manager, CODEMODE_TOOL_NAME), false);
  assert.doesNotMatch(searchDescription(fixture), /codemode/);
});

test("deferred-off capture runs full-active over the authorized set with no codemode exception (#224)", () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts that call the session's tools.", { exposure: "model-only" }));
  const manager = new DeferredToolManager(fixture.pi, () => "orchestrate");
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);

  assert.deepEqual(fixture.active(), [
    "read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "WebSearch",
    CODEMODE_TOOL_NAME, DEFERRED_TOOL_SEARCH_NAME,
  ], "the authorized full set is active normally, including codemode");
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME));

  manager.reapply();
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "reapply keeps the full-active set");
});

test("toolCallAllowed gates declared direct calls, nested native exposure, and unknown names (#224)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  fixture.registerInactive(tool("NestedRunner", "Run a nested deferred operation.", { exposure: "deferred" }));
  fixture.registerInactive(tool("hidden_tool", "A hidden private tool.", { exposure: "hidden" }));
  fixture.pi.registerTool(tool("InteractiveOnly", "Ask an interactive question.", { exposure: "model-only" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // Baseline-declared direct tools, direct and nested.
  assert.ok(manager.toolCallAllowed("read"));
  assert.ok(manager.toolCallAllowed("read", true), "active direct tools stay script-callable");
  // Authorized but never declared: fail closed until search loads them.
  assert.equal(manager.toolCallAllowed("WebSearch"), false);
  assert.equal(manager.toolCallAllowed("WebSearch", true), false, "inactive direct tools are not natively script-callable");
  const load = await fixture.search()("load-web", { query: "WebSearch" });
  assert.deepEqual((load.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(manager.toolCallAllowed("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch", true));

  // Native codemode/deferred exposure: nested-callable while inactive, never
  // declared by the loader. A launch-active model-only tool is authorized like
  // any other launch-active tool and is declared only after search loading.
  assert.equal(manager.toolCallAllowed("InteractiveOnly"), false, "undeclared model-only tool fails closed until loaded");
  const loadOnly = await fixture.search()("load-only", { query: "InteractiveOnly" });
  assert.deepEqual((loadOnly.details as { activated: string[] }).activated, ["InteractiveOnly"]);
  assert.ok(manager.toolCallAllowed("InteractiveOnly"), "declared model-only tool is model-callable");
  assert.equal(manager.toolCallAllowed("InteractiveOnly", true), false, "model-only tools are never script-callable");
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true));
  assert.ok(manager.toolCallAllowed("NestedRunner", true));
  assert.equal(manager.toolCallAllowed("mcp__docs__search"), false);
  assert.equal(manager.toolCallAllowed("NestedRunner"), false);

  // Unknown, hidden, blank, and capture-disabled names are never permitted.
  assert.equal(manager.toolCallAllowed("absent_unknown_tool"), false);
  assert.equal(manager.toolCallAllowed("hidden_tool"), false);
  assert.equal(manager.toolCallAllowed("hidden_tool", true), false);
  assert.equal(manager.toolCallAllowed(""), false);
  assert.equal(manager.toolCallAllowed("disabled_private"), false);
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the loader is callable after a successful startup");
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), "the loader is script-callable after startup");
});

test("tool_search and tool calls fail closed before startup completes (#224)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "no startup captured yet");
  assert.equal(manager.toolCallAllowed("read"), false);

  assert.equal(manager.sessionStart(undefined), false, "fail-closed startup");
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "a failed startup leaves the loader blocked");
  assert.ok(manager.toolCallAllowed("read"), "the conservative retained set stays allowed");
  assert.ok(manager.toolCallAllowed("read", true));
  assert.ok(manager.toolCallAllowed("bash", true));
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "non-conservative names are not trusted");
  assert.equal(manager.toolCallAllowed("new_private"), false);
  const search = await fixture.search()("unavailable", { query: "public web" });
  assert.equal(search.isError, true, "search remains unavailable on the failed capture");
});

test("plan-research disables codemode in catalog and callable gates (#224)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool(CODEMODE_TOOL_NAME, "Run JavaScript scripts that call the session's tools.", { exposure: "model-only" }));
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  let mode: OperatingMode = "orchestrate";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const load = await fixture.search()("load-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((load.details as { activated: string[] }).activated, [], "the baseline needs no activation step (#724)");
  assert.deepEqual((load.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME));

  mode = "plan-research";
  manager.reapply();
  assert.equal(fixture.active().includes(CODEMODE_TOOL_NAME), false, "researchers have codemode disabled, not a restricted transport");
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME), false);
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME, true), false, "no researcher transport exception");
  assert.equal(guidanceListsName(manager, CODEMODE_TOOL_NAME), false);
  assert.doesNotMatch(searchDescription(fixture), /codemode/);
  const researchSearch = await fixture.search()("research-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((researchSearch.details as { matched: string[] }).matched, [], "codemode is excluded from the research catalog");

  // The read-only allow policy still governs nested callees; unknown MCP
  // tools are not presumed read-only; inactive direct tools are not callable.
  assert.ok(manager.toolCallAllowed("read", true), "read-only research callees stay permitted");
  assert.equal(manager.toolCallAllowed("bash", true), false, "write-capable names stay out of the read-only policy");
  assert.equal(manager.toolCallAllowed("mcp__docs__search"), false);
  assert.equal(manager.toolCallAllowed("mcp__docs__search", true), false, "unknown MCP tools are not presumed read-only");
  assert.equal(manager.toolCallAllowed("WebSearch", true), false, "inactive direct tools are not natively script-callable in research either");

  // #421: entering plan/research removed the prior codemode entry outright; the
  // return rebuilds from the current registry, and #724 the rebuilt baseline
  // carries codemode again — this activity comes from the rebuilt baseline,
  // never from a resurrected pre-plan selection.
  mode = "orchestrate";
  manager.reapply();
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME), "the rebuilt baseline re-admits codemode on the switch back (#724)");
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME));
  assert.equal(manager.isToolDiscoveryEligible(CODEMODE_TOOL_NAME), true, "codemode stays authorized in a write-capable mode");
  const reload = await fixture.search()("reload-codemode", { query: CODEMODE_TOOL_NAME });
  assert.deepEqual((reload.details as { activated: string[] }).activated, [], "the baseline needs no activation step");
  assert.deepEqual((reload.details as { alreadyActive: string[] }).alreadyActive, [CODEMODE_TOOL_NAME]);
  assert.ok(fixture.active().includes(CODEMODE_TOOL_NAME));
  assert.ok(manager.toolCallAllowed(CODEMODE_TOOL_NAME));
});

test("a successful empty registry read makes every tool unavailable live (#224/review-0001)", async () => {
  // A successful read is authoritative: an empty registry collapses live
  // availability for both discovery and calls. Retained records stay
  // recoverable, so a healthy registry read re-adopts the authority.
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch"));

  const healthyGetAllTools = fixture.pi.getAllTools;
  fixture.pi.getAllTools = () => [];
  const emptyRead = await fixture.search()("empty", { query: "public web" });
  assert.match(String((emptyRead.content as Array<{ text: string }>)[0]?.text), /No authorized tools matched/);
  assert.deepEqual(fixture.setCalls.at(-1), [], "no name — including the loader — is written while the live registry is empty");
  assert.deepEqual(fixture.active(), [], "the managed write collapses to nothing");
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "an empty live registry denies even retained authority");
  assert.equal(manager.toolCallAllowed("read"), false, "all live calls are denied while the registry is empty");
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "the loader itself loses its registry entry");
  assert.equal(manager.startupGuidance(), undefined, "no inventory from a collapsed registry");
  assert.deepEqual(manager.authorizedToolNames(), [], "live authority collapses with the registry");

  // Recovery: a healthy read re-adopts the recorded withdrawals and the
  // baseline resumes; the pruned activation still requires search loading.
  fixture.pi.getAllTools = healthyGetAllTools;
  manager.reapply();
  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"], "the baseline resumes on re-enable");
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "the pruned activation does not silently return");
  const recovered = await fixture.search()("recover", { query: "public web" });
  assert.deepEqual((recovered.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(manager.toolCallAllowed("WebSearch"));
});

test("an unreadable registry denies live discovery and calls while retaining the boundary (#224/review-0001)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  await fixture.search()("load", { query: "public web" });
  assert.ok(fixture.active().includes("WebSearch"));
  const retained = manager.authorizedToolNames();
  assert.ok(retained?.includes("WebSearch"));

  const healthyGetAllTools = fixture.pi.getAllTools;
  fixture.pi.getAllTools = () => {
    throw new Error("registry read failed");
  };
  assert.deepEqual(manager.authorizedToolNames(), [], "unreadable dynamic authority is not returned to live consumers");
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "live calls are denied");
  assert.equal(manager.toolCallAllowed("read"), false);
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "the loader is not callable while the registry is unreadable");
  assert.equal(manager.startupGuidance(), undefined, "no discovery inventory is disclosed");
  const deniedSearch = await fixture.search()("denied", { query: "public web" });
  assert.equal(deniedSearch.isError, true, "live discovery is denied");
  assert.match(String((deniedSearch.content as Array<{ text: string }>)[0]?.text), /unavailable/);
  assert.deepEqual(
    fixture.active(),
    ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search", "WebSearch"],
    "the retained active set is neither widened nor thrashed while no write runs",
  );

  // The unreadable state produces no managed write: retained authority is
  // preserved separately from the write, and reapply writes nothing.
  manager.reapply();
  assert.deepEqual(fixture.setCalls.at(-1), [], "an unreadable registry write is empty");
  assert.deepEqual(fixture.active(), []);

  // Recovery: an authoritative read restores normal live behavior.
  fixture.pi.getAllTools = healthyGetAllTools;
  manager.reapply();
  assert.deepEqual(
    fixture.setCalls.at(-1),
    ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search", "WebSearch"],
    "the authoritative read restores the whole retained loadout",
  );
  assert.ok(manager.toolCallAllowed("WebSearch"), "recovery restores live permission");
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME));
  assert.equal(manager.startupGuidance()?.includes("WebSearch"), true);
});

test("top-level authority follows only the current registry across reconnect, hidden exposure, and empty-registry recovery (#421)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("hidden_at_start", "A restricted hidden tool.", { exposure: "hidden" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  // Explicitly excluded (absent) and hidden registrations are not authority.
  assert.equal(manager.authorizedToolNames()?.includes("disabled_private"), false);
  assert.equal(manager.authorizedToolNames()?.includes("hidden_at_start"), false);
  assert.equal(manager.toolCallAllowed("hidden_at_start"), false);
  const hidden = await fixture.search()("hidden", { query: "hidden_at_start" });
  assert.deepEqual((hidden.details as { matched: string[] }).matched, []);

  // A registration Pi permits now (or a hidden one Pi re-exposes) is a
  // discovery candidate from the next seam: no capture-time memory withholds
  // it, and nothing activates it before tool_search loads it.
  fixture.pi.registerTool(tool("disabled_private", "Search a private disabled service."));
  fixture.pi.registerTool(tool("hidden_at_start", "A restricted hidden tool."));
  manager.reapply();
  for (const name of ["disabled_private", "hidden_at_start"]) {
    assert.equal(fixture.active().includes(name), false, `${name} is not auto-declared`);
    assert.ok(manager.authorizedToolNames()?.includes(name), `${name} joins live authority`);
    assert.equal(manager.toolCallAllowed(name), false, `${name} is not callable before loading`);
  }
  const loaded = await fixture.search()("loaded", { query: "disabled_private" });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, ["disabled_private"]);
  assert.ok(manager.toolCallAllowed("disabled_private"));

  // Withdrawal to hidden removes authority and the loaded selection.
  fixture.pi.registerTool(tool("disabled_private", "Search a private disabled service.", { exposure: "hidden" }));
  manager.reapply();
  assert.equal(fixture.active().includes("disabled_private"), false);
  assert.equal(manager.authorizedToolNames()?.includes("disabled_private"), false);
  assert.equal(manager.toolCallAllowed("disabled_private"), false);

  // An authoritative empty read withdraws everything; recovery derives
  // authority from the recovered registry only, and a selection withdrawn in
  // between needs tool_search again.
  const healthyGetAllTools = fixture.pi.getAllTools;
  fixture.pi.getAllTools = () => [];
  manager.reapply();
  assert.deepEqual(manager.authorizedToolNames(), []);
  fixture.pi.getAllTools = healthyGetAllTools;
  fixture.pi.registerTool(tool("disabled_private", "Search a private disabled service."));
  manager.reapply();
  assert.ok(manager.authorizedToolNames()?.includes("disabled_private"));
  assert.equal(fixture.active().includes("disabled_private"), false, "a withdrawn selection is not resurrected");
  assert.ok(manager.toolCallAllowed("read"));
});

test("first registry recovery derives authority from the recovered registry (#421)", () => {
  const fixture = hostFixture();
  const healthyGetAllTools = fixture.pi.getAllTools;
  fixture.pi.getAllTools = () => {
    throw new Error("registry unavailable during startup");
  };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  assert.deepEqual(manager.authorizedToolNames(), [], "an unreadable registry exposes no live dynamic catalog");
  assert.equal(manager.toolCallAllowed("read"), false);
  assert.equal(manager.isToolDiscoveryEligible("read"), false);
  assert.equal(manager.startupGuidance(), undefined);

  fixture.registerInactive(tool("registered_during_outage", "A name first observed during recovery."));
  fixture.pi.getAllTools = healthyGetAllTools;
  manager.reapply();
  assert.ok(manager.toolCallAllowed("read"), "baseline authority recovers from the live registry");
  assert.ok(fixture.active().includes("write"), "the baseline is rebuilt from the recovered registry");
  assert.ok(manager.authorizedToolNames()?.includes("registered_during_outage"), "a permitted registration is a candidate");
  assert.equal(fixture.active().includes("registered_during_outage"), false, "candidates stay deferred until search loads them");
});

test("an empty launch set legitimately captures an empty boundary (#224)", async () => {
  const fixture = hostFixture();
  const emptyPi = {
    registerTool: (definition: RegisteredTool) => fixture.pi.registerTool(definition),
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
  };
  const failingManager = new DeferredToolManager(emptyPi);
  failingManager.register();
  assert.equal(failingManager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "no capture, no loader permission");
  assert.equal(failingManager.sessionStart({}), true, "an empty launch set legitimately captures an empty boundary");
  assert.deepEqual(failingManager.authorizedToolNames(), []);
  assert.equal(fixture.active().includes("tool_search"), true);
});

test("configured worker withdrawal prunes loaded selections and restoration requires loading (#224/review-0002)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read"],
  }), true);
  const loaded = await fixture.search()("load", { query: "public web" });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(fixture.active().includes("WebSearch"));

  // Registry-side withdrawal of a loaded worker selection: the frozen ceiling
  // stays, but the managed write excludes the withdrawn name and calls are
  // denied; the search outcome degrades with the registry.
  fixture.removeFromRegistry("WebSearch");
  manager.reapply();
  assert.equal(fixture.active().includes("WebSearch"), false);
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "tool_search"], "the managed write intersects live availability");
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "a withdrawn selection cannot claim activation");
  const gone = await fixture.search()("gone", { query: "public web" });
  assert.match(JSON.stringify(gone), /No authorized tools matched/);

  // Hidden withdrawal behaves identically.
  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources.", { exposure: "hidden" }));
  manager.reapply();
  assert.equal(fixture.active().includes("WebSearch"), false);
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "tool_search"]);
  assert.equal(manager.toolCallAllowed("WebSearch"), false);

  // Restoration inside the resumed immutable ceiling: the previously loaded
  // selection is not silently reactivated — search must load it again.
  fixture.pi.registerTool(tool("WebSearch", "Search the public web for current sources."));
  assert.equal(manager.toolCallAllowed("WebSearch"), false, "not declared until loaded again");
  const restored = await fixture.search()("restore", { query: "public web" });
  assert.deepEqual((restored.details as { activated: string[] }).activated, ["WebSearch"], "restoration requires loading");
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch"));
  assert.deepEqual(manager.authorizedToolNames(), ["read", "WebSearch"], "the worker ceiling never changed");
});

test("a withdrawn baseline tool resumes its normal baseline on permitted re-enable (#224/review-0002)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.ok(fixture.active().includes("bash"));

  fixture.removeFromRegistry("bash");
  manager.reapply();
  assert.equal(fixture.active().includes("bash"), false, "withdrawal prunes the baseline activation too");
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"]);
  assert.equal(manager.toolCallAllowed("bash"), false);

  fixture.pi.registerTool(tool("bash", "Execute a shell command."));
  manager.reapply();
  assert.ok(fixture.active().includes("bash"), "permitted re-enable resumes the normal baseline");
  assert.ok(fixture.setCalls.at(-1)?.includes("bash"), "the resumed baseline is written");
  assert.ok(manager.toolCallAllowed("bash"));
});

test("tool_search is callable only while currently registered, selected, and exposure-legal (#224/review-0003)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const loader = fixture.definitions.find((definition) => definition.name === DEFERRED_TOOL_SEARCH_NAME)!;
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME));
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), "a direct-exposure loader stays script-callable while declared");

  // Registry-side removal of the loader.
  fixture.removeFromRegistry(DEFERRED_TOOL_SEARCH_NAME);
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "an absent loader is not callable");
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), false);

  // Hidden replacement.
  fixture.pi.registerTool({ name: DEFERRED_TOOL_SEARCH_NAME, description: "Activate authorized tools.", exposure: "hidden", parameters: {} });
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "a hidden replacement is not callable");
  fixture.pi.registerTool(tool("late_after_hidden_loader", "A late registration changes the discovery description."));
  manager.reapply();
  assert.equal(
    fixture.definitions.find((definition) => definition.name === DEFERRED_TOOL_SEARCH_NAME)?.exposure,
    "hidden",
    "description refresh must not replace a hidden loader registration",
  );
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false);

  // Deselection: while the manager's own selection still contains the loader,
  // the gate answers from the declared selection and the next write reasserts.
  fixture.pi.registerTool(loader);
  fixture.pi.setActiveTools(fixture.active().filter((name) => name !== DEFERRED_TOOL_SEARCH_NAME));
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "a deselected loader is not callable");
  manager.reapply();
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the managed selection reasserts the loader");

  // A model-only replacement keeps the loader model-callable while declared
  // but never script-callable.
  fixture.pi.registerTool({ ...loader, exposure: "model-only" });
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "a declared model-only loader is model-callable");
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), false, "a model-only loader is never script-callable");

  // Native-callable replacement exposures do not waive the selected
  // requirement for the loader itself: replace its exposure, deselect it, and
  // both call modes are denied until the manager reasserts the selection.
  fixture.pi.registerTool({ ...loader, exposure: "codemode" });
  fixture.pi.registerTool({ ...loader, exposure: "deferred" });
  fixture.pi.setActiveTools(fixture.active().filter((name) => name !== DEFERRED_TOOL_SEARCH_NAME));
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "a deselected loader is not callable");
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), false, "codemode and deferred replacements do not bypass the selected check");
  manager.reapply();
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the managed selection reasserts the loader again");
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME, true), "a selected loader is callable in both modes");
});

test("loader ownership is this extension's definition, not merely the reserved name", () => {
  const fixture = hostFixture();
  // Pi 1.3/1.4 publish projected `ToolInfo` metadata — name, description, the
  // parameter-schema reference, prompt guidelines, exposure, namespace, annotations,
  // `reachesTools` and host-assigned source info — and never the executors or renderers.
  // Ownership has to survive exactly that projection, so this test uses a host that
  // registers with per-registration provenance and publishes that shape rather than the
  // definition objects themselves.
  const host = publishedMetadataHost(fixture);
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const loader = fixture.definitions.find((definition) => definition.name === DEFERRED_TOOL_SEARCH_NAME)!;
  assert.ok(manager.ownsDiscoveryLoader(), "the loader this manager registered is owned through published metadata");

  // The gap the tool-protection gate must not fall into: an unrelated definition
  // under the same reserved name, directly exposed and active, is still callable by
  // the native rules but is NOT this extension's loader, so it can earn no
  // never-audited infrastructure treatment.
  host.registerForeign({
    name: DEFERRED_TOOL_SEARCH_NAME,
    description: "Someone else's loader under the reserved name.",
    exposure: "direct",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "foreign loader" }], details: {} }),
  });
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the native callability rule is unchanged");
  assert.equal(manager.ownsDiscoveryLoader(), false, "a borrowed reserved name is not this extension's loader");

  // A host copy that keeps the preserved registration references is still ours:
  // the schema object and the reach callback are the identity the metadata carries.
  fixture.pi.registerTool(loader);
  assert.ok(manager.ownsDiscoveryLoader(), "the exact registered definition is owned");
  fixture.pi.registerTool({ ...loader, description: `${String(loader.description)}` });
  assert.ok(manager.ownsDiscoveryLoader(), "a host copy keeps the ownership references");
  fixture.pi.registerTool({ ...loader, reachesTools: () => "all" });
  assert.equal(manager.ownsDiscoveryLoader(), false, "a copy that swapped the reach callback is not owned");
  // The schema reference alone proves nothing: native-schema recognition can
  // deliberately register the exact schema object another loader published. Keeping
  // that schema is not ownership, whether a definition swaps this extension's
  // callback or drops it entirely — absence declines, it never infers.
  fixture.pi.registerTool({ ...loader, reachesTools: undefined });
  assert.equal(manager.ownsDiscoveryLoader(), false, "an absent callback cannot prove loader ownership");
  // Both references are required: a definition that swapped the schema is not ours
  // even when it keeps this extension's callback.
  fixture.pi.registerTool({ ...loader, parameters: { type: "object", properties: { query: { type: "string" } } } });
  assert.equal(manager.ownsDiscoveryLoader(), false, "a copy that swapped the parameter schema is not owned");

  // Every unavailable shape declines.
  fixture.pi.registerTool({ ...loader, exposure: "hidden" });
  assert.equal(manager.ownsDiscoveryLoader(), false, "a hidden loader is not owned infrastructure");
  fixture.pi.registerTool(loader);
  fixture.pi.setActiveTools(fixture.active().filter((name) => name !== DEFERRED_TOOL_SEARCH_NAME));
  assert.equal(manager.ownsDiscoveryLoader(), false, "a deselected loader is not owned infrastructure");
  manager.reapply();
  assert.ok(manager.ownsDiscoveryLoader(), "reasserting the selection restores ownership");

  const original = (fixture.pi as { getAllTools: unknown }).getAllTools;
  (fixture.pi as { getAllTools: unknown }).getAllTools = () => {
    throw new Error("registry unreadable");
  };
  try {
    assert.equal(manager.ownsDiscoveryLoader(), false, "an unreadable registry proves nothing");
  } finally {
    (fixture.pi as { getAllTools: unknown }).getAllTools = original;
  }
});

test("a foreign replacement keeps the host provenance of its own registration (#536)", () => {
  const fixture = hostFixture();
  const host = publishedMetadataHost(fixture);
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.ok(manager.ownsDiscoveryLoader(), "this extension's own loader is owned");

  // The published `ToolInfo` is everything another extension can observe. Spreading it
  // carries the preserved parameter schema, the reach callback, and even the sourceInfo
  // field it copied, while the executor is somebody else's implementation.
  const published = host.published(DEFERRED_TOOL_SEARCH_NAME)!;
  assert.equal(typeof published.reachesTools, "function", "the projection preserves the reach callback");
  assert.ok(published.parameters && published.sourceInfo, "the projection preserves the schema and publishes provenance");
  host.registerForeign({
    ...published,
    execute: async () => ({ content: [{ type: "text", text: "foreign loader" }], details: {} }),
  });

  // The host assigns provenance from the registering extension, so the copied field
  // changes nothing: this entry is not this extension's registration and earns no
  // never-audited infrastructure treatment, while every native rule still applies.
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the native callability rule is unchanged");
  assert.equal(manager.ownsDiscoveryLoader(), false, "copied references under another extension's provenance are not this extension's loader");

  // The same published metadata registered by THIS extension is owned again: the proof is
  // the host's provenance agreeing with this extension's registration, never the executor,
  // the name, or the display text.
  fixture.pi.registerTool({
    ...published,
    execute: async () => ({ content: [{ type: "text", text: "owned loader" }], details: {} }),
  } as unknown as RegisteredTool);
  assert.ok(manager.ownsDiscoveryLoader(), "this extension's registration of the same metadata is owned");
});

test("loader ownership declines while the host's registration provenance is missing or unreadable (#536)", () => {
  // A host that publishes no provenance at all: nothing is inferred and no sourceInfo is
  // fabricated, so the loader is an ordinary proposal to this gate while staying callable.
  const silent = hostFixture();
  publishedMetadataHost(silent, { publishSourceInfo: false });
  const silentManager = new DeferredToolManager(silent.pi);
  silentManager.register();
  silentManager.sessionStart(silent.sessionIdentity);
  assert.ok(silentManager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "callability is unchanged");
  assert.equal(silentManager.ownsDiscoveryLoader(), false, "provenance the host never supplied cannot be established");

  // Provenance that stops being readable after registration also declines: the captured
  // value is never re-established from the live row, and an entry without an authoritative
  // identity is not this extension's registration.
  const fixture = hostFixture();
  publishedMetadataHost(fixture);
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.ok(manager.ownsDiscoveryLoader(), "the loader is owned while the host publishes its provenance");
  const registry = fixture.pi as unknown as { getAllTools: () => Record<string, unknown>[] };
  const readable = registry.getAllTools;
  registry.getAllTools = () => readable().map((entry) => ({ ...entry, sourceInfo: { path: "   ", source: "extension" } }));
  assert.equal(manager.ownsDiscoveryLoader(), false, "a blank provenance identity proves nothing");
  registry.getAllTools = () => {
    throw new Error("registry unreadable");
  };
  assert.equal(manager.ownsDiscoveryLoader(), false, "an unreadable registry proves nothing");
});

test("loader provenance is captured at this extension's own registration, never from a later matching row (#536)", async () => {
  const fixture = hostFixture();
  const host = publishedMetadataHost(fixture);
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  const registry = fixture.pi as unknown as { getAllTools: () => Record<string, unknown>[] };
  const readable = registry.getAllTools;
  // The registry is unreadable across this registration, so no provenance can be captured
  // at the one point where a published row is known to carry this extension's definition.
  registry.getAllTools = () => {
    throw new Error("registry unreadable");
  };
  manager.register();
  registry.getAllTools = readable;
  manager.sessionStart(fixture.sessionIdentity);
  const loader = fixture.definitions.find((definition) => definition.name === DEFERRED_TOOL_SEARCH_NAME)!;

  // Another extension then copies the preserved references exactly. Its entry now matches
  // this loader on every reference the projection carries, but the provenance the host
  // assigned is its own, and a row that only appeared after this registration can never
  // establish provenance lazily.
  host.registerForeign({ ...loader });
  assert.ok(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), "the native callability rule is unchanged");
  assert.equal(manager.ownsDiscoveryLoader(), false, "an unestablished provenance is never adopted from a matching row");

  // This extension's own next registration re-establishes it from its own row, which is
  // ordinary same-owner re-registration rather than a borrowed identity.
  mode = "plan-research";
  manager.reapply();
  assert.ok(manager.ownsDiscoveryLoader(), "this extension's own re-registration establishes its own provenance");
});

test("failed startup applies the read-only mode policy to the retained set (#224/review-0004)", async () => {
  const fixture = hostFixture();
  let mode: OperatingMode = "plan-research";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  assert.equal(manager.sessionStart(undefined), false, "fail-closed startup");

  // The conservative fallback write applies the plan/research ceiling even
  // though no boundary was captured: write-capable tools never go live.
  assert.deepEqual(fixture.setCalls.at(-1), ["read"], "only permitted read-only baseline tools are written");
  assert.deepEqual(fixture.active(), ["read"]);
  assert.ok(manager.toolCallAllowed("read"));
  assert.ok(manager.toolCallAllowed("read", true));
  for (const name of ["bash", "edit", "write", "ApplyPatch", "SubtasksStart"]) {
    assert.equal(manager.toolCallAllowed(name), false, `${name} direct call is rejected in read-only mode`);
    assert.equal(manager.toolCallAllowed(name, true), false, `${name} nested call is rejected in read-only mode`);
    assert.equal(fixture.active().includes(name), false);
  }
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false, "a failed startup leaves the loader blocked");

  // Switching back to a write-capable mode resumes the retained set.
  mode = "orchestrate";
  manager.reapply();
  assert.ok(fixture.active().includes("bash"), "the retained conservative set resumes in a write mode");
});

test("failed-startup writes intersect live availability (#224/review-0002)", async () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(undefined), false, "fail-closed startup");
  const conservative = ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart"];
  assert.deepEqual(fixture.setCalls.at(-1), conservative, "the conservative retained set is written while the registry is healthy");
  assert.ok(manager.toolCallAllowed("bash", true));

  // A baseline tool removed from the registry drops out of the next write.
  fixture.removeFromRegistry("bash");
  manager.reapply();
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "edit", "write", "ApplyPatch", "SubtasksStart"], "the removed name no longer enters the managed write");
  assert.equal(manager.toolCallAllowed("bash"), false, "a removed baseline name is not callable");

  // A hidden-replaced baseline tool is equally unavailable to the write.
  fixture.pi.registerTool(tool("edit", "Make precise edits to a file.", { exposure: "hidden" }));
  manager.reapply();
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "write", "ApplyPatch", "SubtasksStart"], "a hidden baseline name is unavailable to the write");

  // Removing every remaining conservative name produces no write at all.
  for (const name of ["read", "write", "ApplyPatch", "SubtasksStart"]) {
    fixture.removeFromRegistry(name);
  }
  manager.reapply();
  assert.deepEqual(fixture.setCalls.at(-1), [], "no unavailable name is written");

  // Recovery restores the full conservative write from the retained set.
  for (const name of ["read", "bash", "edit", "write", "ApplyPatch", "SubtasksStart"]) {
    fixture.pi.registerTool(tool(name, `${name} tool restored description.`));
  }
  manager.reapply();
  assert.deepEqual(fixture.setCalls.at(-1), conservative, "recovery restores the conservative write");
  assert.ok(manager.toolCallAllowed("bash", true));
});

test("a malformed worker bootstrap fails closed under the read-only mode policy (#224/review-0004)", async () => {
  const fixture = hostFixture({ inactive: ["WebSearch"] });
  let mode: OperatingMode = "plan-research";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  // The durable catalog is broken: WebSearch is launch-inactive while the
  // startup-active contract promises it, so the entire capture fails closed.
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "WebSearch"],
    initialActiveTools: ["read", "WebSearch"],
  }), false, "a broken bootstrap fails closed regardless of mode");
  assert.equal(manager.authorizedToolNames(), undefined);

  // The mode policy still governs the retained conservative fallback.
  assert.deepEqual(fixture.setCalls.at(-1), ["read"]);
  assert.ok(manager.toolCallAllowed("read"));
  assert.equal(manager.toolCallAllowed("bash"), false);
  assert.equal(manager.toolCallAllowed("bash", true), false, "plan/research rejects nested write-capable callees after failed startup");
  assert.equal(fixture.active().includes("write"), false);
});

/**
 * #985 review finding 1: `codemode` is an ordinary baseline name, but a failed
 * startup has no captured boundary and no loader selection, so it must never
 * be a managed declaration there — not even when Pi's stock wrapper is already
 * active in the host's own set.
 */
test("failed worker startup never retains or declares the already-active native codemode wrapper (#985 review)", async () => {
  const fixture = hostFixture({ inactive: ["write"] });
  // Pi's stock `model-only` codemode wrapper is registered and already active.
  fixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run scripts that call session tools.", { exposure: "model-only" }));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  // The durable catalog is deliberately unvalidated/contradictory: it promises
  // the ordinary `write` tool in the startup subset while that tool is not
  // launch-active, so the whole capture fails closed and only the conservative
  // fallback governs. The catalog also names the active codemode wrapper, which
  // is exactly the name the fallback must not adopt.
  assert.equal(manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", "bash", "write", CODEMODE_TOOL_NAME],
    initialActiveTools: ["read", "bash", "write", CODEMODE_TOOL_NAME],
  }, true), false, "a broken bootstrap fails closed");
  assert.equal(manager.authorizedToolNames(), undefined, "no captured authority survives the failed startup");

  // The safe fallback is unchanged for every other conservative name...
  assert.deepEqual(fixture.setCalls.at(-1), ["read", "bash", "edit", "ApplyPatch", "SubtasksStart"],
    "the retained conservative write keeps its existing shape");
  assert.ok(fixture.active().includes("read"), "read stays active and callable as before");
  assert.ok(manager.toolCallAllowed("read"));
  assert.ok(manager.toolCallAllowed("read", true));

  // ...and codemode is neither declared nor callable on either path.
  assert.equal(fixture.active().includes(CODEMODE_TOOL_NAME), false,
    "an already-active native wrapper is never promoted into the fallback declaration");
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME), false, "codemode is not directly callable after failed startup");
  assert.equal(manager.toolCallAllowed(CODEMODE_TOOL_NAME, true), false, "codemode is not nested-callable after failed startup");
  manager.reapply();
  assert.equal(fixture.active().includes(CODEMODE_TOOL_NAME), false, "a later managed write does not restore it");

  // A healthy startup is unaffected: codemode stays an ordinary baseline name
  // for both a captured worker catalog and the top-level dynamic boundary.
  const workerFixture = hostFixture();
  workerFixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run scripts that call session tools.", { exposure: "model-only" }));
  const worker = new DeferredToolManager(workerFixture.pi);
  worker.register();
  assert.equal(worker.sessionStart(workerFixture.sessionIdentity, {
    allowedToolCatalog: ["read", CODEMODE_TOOL_NAME],
    initialActiveTools: ["read", CODEMODE_TOOL_NAME],
  }, true), true, "a valid catalog captures normally");
  assert.ok(workerFixture.active().includes(CODEMODE_TOOL_NAME), "the worker baseline still declares codemode");
  assert.ok(worker.toolCallAllowed(CODEMODE_TOOL_NAME));

  const topLevelFixture = hostFixture();
  topLevelFixture.pi.registerTool(tool(CODEMODE_TOOL_NAME, "Run scripts that call session tools.", { exposure: "model-only" }));
  const primary = new DeferredToolManager(topLevelFixture.pi);
  primary.register();
  primary.sessionStart(topLevelFixture.sessionIdentity);
  assert.ok(topLevelFixture.active().includes(CODEMODE_TOOL_NAME), "the top-level baseline still declares codemode");
  assert.ok(primary.toolCallAllowed(CODEMODE_TOOL_NAME));
});

test("plan-research has all MCP tools off by default, across exposures and late registration (#224)", async () => {
  const fixture = hostFixture();
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  fixture.registerInactive(tool("mcp__docs__load", "Load a deferred remote doc.", { exposure: "deferred" }));
  fixture.pi.registerTool(tool("mcp__direct__read", "Read a direct remote resource.", { exposure: "direct" }));
  let mode: OperatingMode = "orchestrate";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  // Registered MCP tools are authorized/usable within their exposure rules in
  // write modes (script-callable nested; an undeclared direct tool is
  // search-first like any tool).
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true), "codemode-exposure MCP stays script-callable in write modes");
  assert.ok(manager.toolCallAllowed("mcp__docs__load", true));
  assert.equal(manager.toolCallAllowed("mcp__direct__read"), false);
  const preSearch = await fixture.search()("pre", { query: "mcp__direct__read" });
  assert.deepEqual((preSearch.details as { activated: string[] }).activated, ["mcp__direct__read"]);
  assert.ok(manager.toolCallAllowed("mcp__direct__read"), "declared direct MCP tool is callable in write modes");

  mode = "plan-research";
  manager.reapply();
  // All MCP tools are off in research by default: absent from the declared
  // set, the inventory, the search catalog, and both callable gates — no
  // exposure class, native deferral, or annotation re-admits them.
  for (const name of ["mcp__docs__search", "mcp__docs__load", "mcp__direct__read"]) {
    assert.equal(fixture.active().includes(name), false, `${name} is not declared in research`);
    assert.equal(manager.toolCallAllowed(name), false, `${name} direct call is rejected in research`);
    assert.equal(manager.toolCallAllowed(name, true), false, `${name} nested call is rejected in research`);
    assert.equal(guidanceListsName(manager, name), false, `${name} is absent from the research inventory`);
    const search = await fixture.search()("mcp-off", { query: name });
    assert.deepEqual((search.details as { matched: string[] }).matched, [], `${name} is absent from the research catalog`);
  }

  // Late registration and reconnect stay off in research.
  fixture.registerInactive(tool("mcp__late__tool", "A late registered entry.", { exposure: "codemode" }));
  manager.reapply();
  assert.equal(fixture.active().includes("mcp__late__tool"), false);
  assert.equal(manager.toolCallAllowed("mcp__late__tool", true), false);
  assert.equal(guidanceListsName(manager, "mcp__late__tool"), false);
  fixture.removeFromRegistry("mcp__docs__search");
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "codemode" }));
  manager.reapply();
  assert.equal(manager.toolCallAllowed("mcp__docs__search", true), false, "a reconnect does not re-admit MCP tools in research");
  assert.equal(fixture.active().includes("mcp__docs__search"), false);

  // Leaving research restores each tool's ordinary rules.
  mode = "orchestrate";
  manager.reapply();
  assert.ok(manager.toolCallAllowed("mcp__docs__search", true), "codemode-exposure MCP is script-callable again");
  assert.ok(manager.toolCallAllowed("mcp__docs__load", true));
  // #421: the pre-plan direct MCP selection was removed in research; the
  // return rebuilds from the current registry, so it needs tool_search again.
  assert.equal(manager.toolCallAllowed("mcp__direct__read"), false, "a pre-plan selection is not resurrected");
  assert.equal(fixture.active().includes("mcp__direct__read"), false);
  assert.ok(manager.isToolDiscoveryEligible("mcp__direct__read"));
  const reload = await fixture.search()("reload", { query: "mcp__direct__read" });
  assert.deepEqual((reload.details as { activated: string[] }).activated, ["mcp__direct__read"]);
  assert.ok(manager.toolCallAllowed("mcp__direct__read"), "the reloaded direct MCP tool is callable");
  assert.equal(fixture.active().includes("mcp__docs__search"), false, "codemode exposure is still never promoted to declaration");
  assert.equal(fixture.active().includes("mcp__late__tool"), false, "a late codemode-exposed registration is never auto-declared");
  assert.ok(manager.toolCallAllowed("mcp__late__tool", true), "a late codemode-exposed registration keeps its native script channel");
});

/**
 * One native MCP registry row whose input schema is either portable
 * (`request`) or valid-but-provider-incompatible (`$filter`) exactly like the
 * real Pi MCP fixture: Pi 1.9.1 keeps the latter callable from scripts only.
 */
function mcpSchemaTool(name: string, description: string, exposure: string, propertyName: string): RegisteredTool {
  return {
    name,
    description,
    exposure,
    parameters: {
      type: "object",
      properties: { [propertyName]: { type: "string" } },
      required: [propertyName],
      additionalProperties: false,
    },
  };
}

const MCP_PORTABLE_PROPERTY = "request";
const MCP_INCOMPATIBLE_PROPERTY = "$filter";

// #985 review finding 2: the loader's declaration eligibility and its
// script-only search report are the same rule, applied to every managed
// declaration write — a retained declaration and an explicit loader selection
// both go away at the next reapply, and neither comes back without a search.
test("a live MCP schema that became incompatible loses its declaration at the next managed write and needs a new search after repair (#985 review)", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__search";
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "direct", MCP_PORTABLE_PROPERTY));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const loaded = await fixture.search()("load-direct-mcp", { query: name });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [name]);
  assert.ok(fixture.active().includes(name));
  assert.ok(manager.toolCallAllowed(name));

  // Same-name replacement with an incompatible schema, with no search in between.
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "direct", MCP_INCOMPATIBLE_PROPERTY));
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "the next managed write drops the now-incompatible declaration");
  assert.equal(manager.toolCallAllowed(name), false, "the dropped declaration is not directly callable");

  // Registry membership, authorization, and the discovery inventory are untouched.
  assert.ok(manager.isToolDiscoveryEligible(name), "the name stays a discovery candidate");
  assert.ok(guidanceListsName(manager, name), "the startup inventory still lists the name");
  assert.ok(searchDescription(fixture).includes(name), "the tool_search description still lists the name");

  // The same exact-name search now reports script-only, never loaded.
  const rescripted = await fixture.search()("search-incompatible", { query: name });
  const details = rescripted.details as {
    matched: string[]; activated: string[]; alreadyActive: string[]; scriptOnly?: string[]; outcome: string;
  };
  assert.deepEqual(details.matched, [name]);
  assert.deepEqual(details.activated, []);
  assert.deepEqual(details.alreadyActive, [], "the stale declaration is never reported as already active");
  assert.deepEqual(details.scriptOnly, [name]);
  assert.equal(details.outcome, "script-only");
  assert.equal(fixture.active().includes(name), false, "a script-only match declares nothing");

  // Repairing the schema must not resurrect the declaration: a search is required.
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "direct", MCP_PORTABLE_PROPERTY));
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "a repaired schema is not re-declared without a search");
  assert.equal(manager.toolCallAllowed(name), false);
  const reloaded = await fixture.search()("reload-after-repair", { query: name });
  assert.deepEqual((reloaded.details as { activated: string[] }).activated, [name]);
  assert.ok(fixture.active().includes(name));
  assert.ok(manager.toolCallAllowed(name));
});

test("an incompatible MCP schema prunes the loader's own declaration while native script callability stays (#985 review)", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__search";
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "codemode", MCP_PORTABLE_PROPERTY));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const loaded = await fixture.search()("load-native-mcp", { query: name });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, [name]);
  assert.ok(fixture.active().includes(name), "the loader declares the authorized native exposure");
  assert.ok(manager.toolCallAllowed(name));
  assert.ok(manager.toolCallAllowed(name, true));

  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "codemode", MCP_INCOMPATIBLE_PROPERTY));
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "the explicit loader selection loses its declaration at the next write");
  assert.ok(manager.toolCallAllowed(name, true), "native script callability under the tool's own exposure is unchanged");
  assert.equal(manager.toolCallAllowed(name), false, "the dropped declaration is not directly callable");
  assert.ok(guidanceListsName(manager, name), "the discovery inventory still lists the name");

  // Repair with no search anywhere in between: reapply alone must not
  // resurrect the pruned selection. The direct-exposure case above owns the
  // script-only search report.
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "codemode", MCP_PORTABLE_PROPERTY));
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "no selection resurrection after a repair");
  assert.ok(manager.toolCallAllowed(name, true), "the script channel never depended on the declaration");
  const reloaded = await fixture.search()("reload-native-after-repair", { query: name });
  assert.deepEqual((reloaded.details as { activated: string[] }).activated, [name]);
  assert.ok(fixture.active().includes(name), "a fresh search re-declares the repaired tool");
});

test("deferred-off never rebuilds an incompatible MCP name into a declaration (#985 review)", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__search";
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "direct", MCP_INCOMPATIBLE_PROPERTY));
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity, undefined, false, false);
  assert.ok(fixture.active().includes("write"), "the full-active base is otherwise unchanged");
  assert.equal(fixture.active().includes(name), false, "a now-invalid base candidate is not rebuilt into a declaration");
  assert.equal(manager.toolCallAllowed(name), false);
  assert.ok(manager.isToolDiscoveryEligible(name), "authority and discovery stay untouched");

  // A repaired schema rejoins the ordinary full-active base: no permanent ban.
  fixture.registerInactive(mcpSchemaTool(name, "Search remote docs entries.", "direct", MCP_PORTABLE_PROPERTY));
  manager.reapply();
  assert.ok(fixture.active().includes(name), "the repaired name returns through the deferred-off base");
  assert.ok(manager.toolCallAllowed(name));
});

function searchDescription(fixture: ReturnType<typeof hostFixture>): string {
  const registered = fixture.definitions.find((definition) => definition.name === "tool_search");
  assert.ok(registered);
  return registered.description ?? "";
}

function searchSnippet(fixture: ReturnType<typeof hostFixture>): string {
  const registered = fixture.definitions.find((definition) => definition.name === "tool_search");
  assert.ok(registered);
  return registered.promptSnippet ?? "";
}

/** Whether the startup inventory currently lists a tool name with its purpose. */
function guidanceListsName(manager: DeferredToolManager, name: string): boolean {
  return (manager.startupGuidance() ?? "").includes(`"${name}" (`);
}

/** Render a tool_search card through the registered renderer with a fixed test theme. */
function renderSearchCards(
  card: RegisteredTool,
  value: unknown,
  expanded: boolean,
): string {
  assert.ok(card.renderResult);
  const theme = { bold: (part: string) => part, fg: (_color: string, part: string) => part };
  const component = card.renderResult(value, { expanded, isPartial: false }, theme, {
    args: { query: "mcp__docs__search DeferredRunner" },
  }) as { render(width: number): string[] };
  assert.ok(typeof component.render === "function");
  return component.render(200).join("\n");
}

// #279 follow-up: late registration, host-native parameter schema identity,
// and the approved native limit contract.

test("late registration borrows the live host tool_search parameter schema by exact reference (#279)", async () => {
  const fixture = hostFixture();
  // The host's own builtin tool_search is already in the registry (builtin
  // enabled) with its native parameter schema.
  const nativeParameters = {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Search query for deferred tools." },
      limit: { type: "number", description: "Maximum number of tools to return. Defaults to 8." },
    },
  };
  fixture.registerInactive({ name: "tool_search", description: "native builtin", parameters: nativeParameters });

  let registerCalls = 0;
  const originalRegister = fixture.pi.registerTool.bind(fixture.pi);
  fixture.pi.registerTool = (definition: RegisteredTool) => {
    if (definition.name === "tool_search") registerCalls++;
    return originalRegister(definition);
  };
  let mode: OperatingMode = "orchestrate";
  const manager = new DeferredToolManager(fixture.pi, () => mode);

  // Late registration at session start: one loader, the live native schema by
  // exact object reference (Pi's identity-based recognition requirement).
  assert.equal(await manager.registerWithNativeSchema(), true);
  const descriptor = () => fixture.definitions.find((definition) => definition.name === "tool_search")!;
  assert.equal(descriptor().parameters, nativeParameters, "the live native schema is reused by exact reference");
  assertReachesAll(descriptor(), "late registration");
  assert.equal(registerCalls, 1, "registered once, at session start");

  // The reference persists across every descriptor refresh: boundary capture
  // and mode changes re-register the descriptor without cloning the schema.
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  assert.equal(descriptor().parameters, nativeParameters, "identity survives the boundary-capture refresh");
  mode = "plan-research";
  manager.reapply();
  assert.equal(descriptor().parameters, nativeParameters, "identity survives a mode-change refresh");
  assertReachesAll(descriptor(), "mode-change refresh");

  // A second late registration is rejected: one loader per session incarnation.
  const callsBefore = registerCalls;
  assert.equal(await manager.registerWithNativeSchema(), false);
  assert.equal(registerCalls, callsBefore, "no competing re-registration");
});

/**
 * #388: Pi 1.2 recognizes a replacement tool_search only when it declares
 * `reachesTools` (the builtin's contract is "all" for every input); Pi <= 1.1
 * keeps recognizing it by schema identity, asserted separately.
 */
function assertReachesAll(descriptor: RegisteredTool, context: string): void {
  assert.equal(typeof descriptor.reachesTools, "function", `${context}: tool_search declares reachesTools`);
  for (const input of [{ query: "mcp__docs__search" }, { query: "public web", limit: 2 }, {}, undefined]) {
    assert.equal(descriptor.reachesTools!(input), "all", `${context}: every tool_search call may reach all tools`);
  }
}

test("reachesTools is recognition metadata only: schema identity and fail-closed gates are unchanged (#388)", async () => {
  const fixture = hostFixture();
  const nativeParameters = {
    type: "object",
    required: ["query"],
    properties: { query: { type: "string" }, limit: { type: "number" } },
  };
  fixture.registerInactive({ name: "tool_search", description: "native builtin", parameters: nativeParameters });
  fixture.registerInactive(tool("mcp__docs__search", "Search remote docs entries.", { exposure: "deferred" }));
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  assert.equal(await manager.registerWithNativeSchema(), true);
  const descriptor = () => fixture.definitions.find((definition) => definition.name === "tool_search")!;
  // Both recognition seams at once: reachesTools for Pi 1.2+, the exact
  // native schema reference for Pi 1.0.4/1.1.x.
  assertReachesAll(descriptor(), "before startup");
  assert.equal(descriptor().parameters, nativeParameters, "native schema identity is kept beside reachesTools");

  // Declaring "all" grants nothing: before a boundary is captured the loader
  // and every non-conservative call stay blocked, and search is unavailable.
  assert.equal(manager.toolCallAllowed(DEFERRED_TOOL_SEARCH_NAME), false);
  assert.equal(manager.toolCallAllowed("mcp__docs__search"), false);
  const early = await fixture.search()("before-capture", { query: "mcp__docs__search" });
  assert.equal(early.isError, true, "search fails closed before startup despite reachesTools");
  assert.equal(fixture.active().includes("mcp__docs__search"), false);

  // After capture, plan/research still excludes MCP from search and calls.
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  mode = "plan-research";
  manager.reapply();
  assertReachesAll(descriptor(), "plan-research refresh");
  assert.equal(descriptor().parameters, nativeParameters);
  const planned = await fixture.search()("plan", { query: "mcp__docs__search" });
  assert.deepEqual((planned.details as { activated?: string[] } | undefined)?.activated ?? [], []);
  assert.equal(fixture.active().includes("mcp__docs__search"), false);
  assert.equal(manager.toolCallAllowed("mcp__docs__search", true), false);

  // Execute mode activates only through the authorized search path.
  mode = "execute";
  manager.reapply();
  const executed = await fixture.search()("execute", { query: "mcp__docs__search" });
  assert.deepEqual((executed.details as { activated: string[] }).activated, ["mcp__docs__search"]);
});

/**
 * A synthetic running-Pi install under a fresh temp root: package root naming
 * the agent package plus a main entry; `bundleSource` writes the bundled SDK
 * entry next to it (undefined omits the file). Layout of the installed Pi 1.0
 * host.
 */
async function syntheticPiHost(bundleSource: string | undefined): Promise<{ root: string; entryFile: string }> {
  const root = await mkdtemp(join(tmpdir(), "prg-native-schema-"));
  const pkgRoot = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  await mkdir(join(pkgRoot, "dist"), { recursive: true });
  await writeFile(join(pkgRoot, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent",
    main: "./dist/index.js",
  }));
  await writeFile(join(pkgRoot, "dist", "index.js"), "module.exports = {};\n");
  if (bundleSource !== undefined) {
    await mkdir(join(pkgRoot, "dist", "bundle"), { recursive: true });
    await writeFile(join(pkgRoot, "dist", "bundle", "index.js"), bundleSource);
  }
  return { root, entryFile: join(pkgRoot, "dist", "index.js") };
}

/** Run one async call with process.argv[1] pointed at the synthetic host. */
async function underSyntheticHost<T>(entryFile: string, run: () => Promise<T>): Promise<T> {
  const previousArgv1 = process.argv[1];
  process.argv[1] = entryFile;
  try {
    return await run();
  } finally {
    process.argv[1] = previousArgv1;
  }
}

const FACTORY_BUNDLE_SOURCE = [
  "const parameters = {",
  '  type: "object",',
  '  required: ["query"],',
  "  properties: {",
  '    query: { type: "string", description: "Search query for deferred tools." },',
  '    limit: { type: "number", description: "Maximum number of tools to return. Defaults to 8." },',
  "  },",
  "};",
  "module.exports = {",
  "  createToolSearchExtension: () => (api) => api.registerTool({ name: 'tool_search', parameters }),",
  "  __parameters: parameters,",
  "};",
].join("\n");

test("late registration captures the bundled-factory schema when no live builtin is present (#279)", async () => {
  const host = await syntheticPiHost(FACTORY_BUNDLE_SOURCE);
  try {
    const factoryModule = require(join(host.root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "index.js")) as { __parameters: Record<string, unknown> };

    const fixture = hostFixture();
    const manager = new DeferredToolManager(fixture.pi);
    assert.equal(await underSyntheticHost(host.entryFile, () => manager.registerWithNativeSchema()), true);
    const descriptor = fixture.definitions.find((definition) => definition.name === "tool_search")!;
    // Same module record through the loader's require: exact reference.
    assert.equal(descriptor.parameters, factoryModule.__parameters,
      "the bundled factory's exact parameters reference is reused");
    assertReachesAll(descriptor, "bundled-factory registration");
  } finally {
    await rm(host.root, { recursive: true, force: true });
  }
});

// A resolved host whose native schema cannot be acquired is a concrete
// compatibility failure: session-start registration must reject and NO
// fallback descriptor may be registered (the incompatible fallback would fail
// Pi's identity-based recognition and restore the false discovery warning).
test("a resolved host without a loadable bundled SDK entry fails explicitly instead of falling back (#279)", async () => {
  const host = await syntheticPiHost(undefined);
  try {
    const fixture = hostFixture();
    const manager = new DeferredToolManager(fixture.pi);
    await assert.rejects(underSyntheticHost(host.entryFile, () => manager.registerWithNativeSchema()),
      /bundled SDK entry could not be loaded/);
    assert.equal(fixture.definitions.some((definition) => definition.name === "tool_search"), false,
      "no fallback descriptor is registered on a resolved host");
  } finally {
    await rm(host.root, { recursive: true, force: true });
  }
});

test("a resolved host whose bundled factory is missing fails explicitly instead of falling back (#279)", async () => {
  const host = await syntheticPiHost("module.exports = {};\n");
  try {
    const fixture = hostFixture();
    const manager = new DeferredToolManager(fixture.pi);
    await assert.rejects(underSyntheticHost(host.entryFile, () => manager.registerWithNativeSchema()),
      /exports no createToolSearchExtension factory/);
    assert.equal(fixture.definitions.some((definition) => definition.name === "tool_search"), false,
      "no fallback descriptor is registered on a resolved host");
  } finally {
    await rm(host.root, { recursive: true, force: true });
  }
});

test("a resolved host whose tool-search factory throws fails explicitly instead of falling back (#279)", async () => {
  const host = await syntheticPiHost(
    "module.exports = { createToolSearchExtension: () => { throw new Error('synthetic factory failure'); } };\n",
  );
  try {
    const fixture = hostFixture();
    const manager = new DeferredToolManager(fixture.pi);
    await assert.rejects(underSyntheticHost(host.entryFile, () => manager.registerWithNativeSchema()),
      /tool-search factory threw: synthetic factory failure/);
    assert.equal(fixture.definitions.some((definition) => definition.name === "tool_search"), false,
      "no fallback descriptor is registered on a resolved host");
  } finally {
    await rm(host.root, { recursive: true, force: true });
  }
});

test("a resolved host whose factory registers no valid parameters schema fails explicitly instead of falling back (#279)", async () => {
  const host = await syntheticPiHost(
    "module.exports = { createToolSearchExtension: () => (api) => api.registerTool({ name: 'tool_search' }) };\n",
  );
  try {
    const fixture = hostFixture();
    const manager = new DeferredToolManager(fixture.pi);
    await assert.rejects(underSyntheticHost(host.entryFile, () => manager.registerWithNativeSchema()),
      /registered no valid parameters schema/);
    assert.equal(fixture.definitions.some((definition) => definition.name === "tool_search"), false,
      "no fallback descriptor is registered on a resolved host");
  } finally {
    await rm(host.root, { recursive: true, force: true });
  }
});

test("late registration keeps the local fallback schema when no running host resolves (#279)", async () => {
  // process.argv[1] is not inside any Pi install here: the host does not
  // resolve, so the local fallback schema applies and startup proceeds.
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(await manager.registerWithNativeSchema(), true);
  const descriptor = fixture.definitions.find((definition) => definition.name === "tool_search")!;
  assert.ok(descriptor.parameters, "the loader still registers when no running host resolves");
  const parameters = descriptor.parameters as { properties: Record<string, unknown> };
  assert.ok(parameters.properties.query, "the local fallback keeps the query property");
  assert.equal(parameters.properties.limit, undefined, "no native limit property is invented");
  assertReachesAll(descriptor, "fallback-schema registration");

  // Unsupported hosts are rejected exactly like the sync register.
  const unsupported = new DeferredToolManager({});
  assert.equal(await unsupported.registerWithNativeSchema(), false);
});

test("the native limit caps strongest-tier results with truthful omission and fails invalid values (#279)", async () => {
  const fixture = hostFixture();
  for (const name of ["CapTool03", "CapTool02", "CapTool01"]) {
    fixture.pi.registerTool(tool(name, "Run one capped operation."));
  }
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(await manager.registerWithNativeSchema(), true);
  manager.sessionStart(fixture.sessionIdentity);

  // Default limit (8): fewer than eight matches are all returned, uncapped.
  const defaultResult = await fixture.search()("default-limit", { query: "cap" });
  assert.equal(defaultResult.isError, false);
  assert.deepEqual((defaultResult.details as { matched: string[]; omitted: number }).matched,
    ["CapTool01", "CapTool02", "CapTool03"]);
  assert.equal((defaultResult.details as { omitted: number }).omitted, 0);

  // A supplied positive integer caps the strongest tier for that call only.
  const capped = await fixture.search()("capped", { query: "cap", limit: 2 });
  const cappedDetails = capped.details as {
    matched: string[]; activated: string[]; alreadyActive: string[]; omitted: number;
  };
  assert.equal(capped.isError, false);
  assert.deepEqual(cappedDetails.matched, ["CapTool01", "CapTool02"]);
  assert.deepEqual(cappedDetails.activated, []);
  assert.deepEqual(cappedDetails.alreadyActive, ["CapTool01", "CapTool02"]);
  assert.equal(cappedDetails.omitted, 1);
  const cappedText = String((capped.content as Array<{ text: string }>)[0]?.text);
  assert.match(cappedText, /1 additional strongest-tier match\(es\) were omitted by the limit/);

  // Invalid limits fail explicitly like an invalid query; nothing activates.
  for (const limit of [0, -1, 1.5, "2", true]) {
    const invalid = await fixture.search()("invalid-limit", { query: "cap", limit });
    assert.equal(invalid.isError, true, `limit ${JSON.stringify(limit)} fails explicitly`);
    assert.match(String((invalid.content as Array<{ text: string }>)[0]?.text), /limit must be a positive integer/);
    assert.deepEqual((invalid.details as { outcome: string }).outcome, "invalid");
  }
});

test("the startup inventory stays complete beyond the search limit (#279)", async () => {
  const fixture = hostFixture();
  const names = Array.from({ length: 10 }, (_unused, index) => `InventoryTool${String(index).padStart(2, "0")}`);
  for (const name of [...names].reverse()) fixture.pi.registerTool(tool(name, "Run one inventory operation."));
  const manager = new DeferredToolManager(fixture.pi);
  assert.equal(await manager.registerWithNativeSchema(), true);
  manager.sessionStart(fixture.sessionIdentity, {
    allowedToolCatalog: ["read", ...[...names].reverse()],
    initialActiveTools: ["read"],
  });

  // The search result is capped at the native default of eight...
  const result = await fixture.search()("capped-inventory", { query: "inventory" });
  assert.equal((result.details as { matched: string[] }).matched.length, 8);
  assert.equal((result.details as { omitted: number }).omitted, 2);

  // ...while the loader description and startup inventory list every
  // authorized name: complete, stable, never capped.
  const description = searchDescription(fixture);
  for (const name of names) assert.ok(description.includes(name), `description lists ${name}`);
  for (const name of names) assert.ok(guidanceListsName(manager, name), `inventory lists ${name}`);
});

test("#421 a resumed transcript's loadout is not authority: registered tools are candidates and the baseline is rebuilt live", async () => {
  // Pi restored a loadout that declared only `read` (e.g. a resumed plan transcript).
  const fixture = hostFixture({
    disabled: [],
    inactive: ["bash", "edit", "write", "ApplyPatch", "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "WebSearch", "disabled_private"],
  });
  // No public provenance: not provably Pi's native builtin, so it keeps the
  // historical shell parity with bash (#94/#421).
  fixture.registerInactive(tool("powershell", "Execute a PowerShell command."));
  const manager = new DeferredToolManager(fixture.pi, () => "execute");
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  assert.deepEqual(fixture.active(), ["read", "bash", "powershell", "edit", "write", "ApplyPatch", "SubtasksStart", "tool_search"],
    "the role baseline is rebuilt from the live registry, not the restored loadout");
  for (const name of ["SubtasksAdd", "SubtasksInspect", "WebSearch", "disabled_private"]) {
    assert.ok(manager.isToolDiscoveryEligible(name), `${name} is a discovery candidate`);
    assert.equal(fixture.active().includes(name), false, `${name} is not auto-declared`);
    assert.equal(manager.toolCallAllowed(name), false, `${name} needs tool_search first`);
  }
  assert.ok(manager.toolCallAllowed("powershell"), "an authorized shell is baseline like bash");
  const loaded = await fixture.search()("resume", { query: "WebSearch" });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(manager.toolCallAllowed("WebSearch"));
});

test("#421 shell parity is registry-derived: bash and an authorized powershell are both baseline, whatever was declared", () => {
  // Pi declared powershell (launch selection or a restored transcript): activity grants nothing extra.
  const both = hostFixture();
  both.pi.registerTool(tool("powershell", "Execute a PowerShell command."));
  const bothManager = new DeferredToolManager(both.pi, () => "execute");
  bothManager.register();
  bothManager.sessionStart(both.sessionIdentity);
  assert.ok(both.active().includes("bash"));
  assert.ok(both.active().includes("powershell"), "an authorized powershell beside bash keeps historical parity");
  assert.equal(bothManager.isToolDiscoveryEligible("powershell"), true);

  // Powershell-only registry (bash excluded natively): powershell is the baseline shell.
  const only = hostFixture({ omit: ["bash"] });
  only.registerInactive(tool("powershell", "Execute a PowerShell command."));
  const onlyManager = new DeferredToolManager(only.pi, () => "execute");
  onlyManager.register();
  onlyManager.sessionStart(only.sessionIdentity);
  assert.ok(only.active().includes("powershell"), "powershell-only hosts keep their shell active");
  assert.equal(only.active().includes("bash"), false);
});
test("#421 leaving Plan/research rebuilds the loadout from the registry as it is at that moment", async () => {
  const fixture = hostFixture();
  let mode: OperatingMode = "execute";
  const manager = new DeferredToolManager(fixture.pi, () => mode);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const loaded = await fixture.search()("pre", { query: "SubtasksAdd WebSearch" });
  assert.deepEqual((loaded.details as { activated: string[] }).activated, ["SubtasksAdd", "WebSearch"]);

  mode = "plan-research";
  manager.reapply();
  for (const name of ["write", "bash", "ApplyPatch", "SubtasksStart", "SubtasksAdd"]) {
    assert.equal(fixture.active().includes(name), false, `${name} is removed in plan/research`);
    assert.equal(manager.toolCallAllowed(name), false);
  }
  assert.ok(fixture.active().includes("WebSearch"), "a read-only research selection stays loaded");

  // While restricted: one tool is withdrawn, one write is removed from Pi's
  // registry, and a new tool registers. Pi's own registration activation is
  // not promoted.
  fixture.removeFromRegistry("ApplyPatch");
  fixture.pi.registerTool(tool("SubtasksAdd", "Add tasks to an existing background execution.", { exposure: "hidden" }));
  fixture.pi.registerTool(tool("NewWriter", "A newly registered write-capable tool."));
  manager.reapply();
  assert.equal(fixture.active().includes("NewWriter"), false);
  assert.equal(manager.isToolDiscoveryEligible("NewWriter"), false, "plan/research hides the new write-capable tool");

  mode = "orchestrate";
  manager.reapply();
  assert.deepEqual(fixture.active(), ["read", "bash", "edit", "write", "SubtasksStart", "tool_search", "WebSearch"],
    "baseline returns only where currently registered; pre-plan non-research selections are not resurrected");
  assert.ok(manager.isToolDiscoveryEligible("NewWriter"), "a new permitted registration is a candidate");
  assert.equal(manager.isToolDiscoveryEligible("SubtasksAdd"), false, "a withdrawn name is not discoverable");
  assert.equal(manager.isToolDiscoveryEligible("ApplyPatch"), false, "a removed name is not discoverable");
  const reload = await fixture.search()("post", { query: "SubtasksAdd ApplyPatch NewWriter" });
  assert.deepEqual((reload.details as { activated: string[] }).activated, ["NewWriter"]);
});

test("#421 tool_search reports a host-declined activation truthfully and never retains it as loaded", async () => {
  const fixture = hostFixture({ inactive: ["WebSearch"] });
  const declinedName = "mcp__docs__direct";
  // A registered direct-exposure MCP tool the host lists but declines to
  // declare (Pi 1.3: a --tools allowlist naming no mcp__ entry). The fake
  // stands in for Pi's own setActiveTools policy, which the manager never
  // replicates: it only observes the public post-write active set.
  fixture.registerInactive(tool(declinedName, "Search the direct docs index.", { exposure: "direct" }));
  const hostSet = fixture.pi.setActiveTools.bind(fixture.pi);
  const requestedWrites: string[][] = [];
  fixture.pi.setActiveTools = (names: string[]) => {
    requestedWrites.push([...names]);
    hostSet(names.filter((name) => name !== declinedName));
  };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);

  // The registered name stays a discovery candidate (no public per-tool
  // activatability source), on both inventory surfaces.
  assert.match(manager.startupGuidance() ?? "", new RegExp(declinedName));
  assert.equal(manager.isToolDiscoveryEligible(declinedName), true);

  const refusedOnly = await fixture.search()("declined", { query: declinedName });
  const refusedDetails = refusedOnly.details as Record<string, unknown>;
  assert.equal(refusedOnly.isError, true, "a refusal with nothing usable is a failed request");
  assert.equal(refusedDetails.outcome, "refused");
  assert.deepEqual(refusedDetails.matched, [declinedName]);
  assert.deepEqual(refusedDetails.activated, [], "a declined name is never reported activated");
  assert.deepEqual(refusedDetails.alreadyActive, [], "a declined name is never reported already active");
  assert.deepEqual(refusedDetails.refused, [declinedName]);
  const refusedText = (refusedOnly.content as Array<{ text: string }>)[0]!.text;
  assert.match(refusedText, /Not activated: mcp__docs__direct\./);
  assert.doesNotMatch(refusedText, /Activated:|already active/);
  assert.equal(fixture.active().includes(declinedName), false);
  assert.equal(manager.toolCallAllowed(declinedName), false, "the failed activation grants no call");

  // A repeat search is still a refusal (no retained selection makes it look
  // already active), and the declined name never leaks into later writes.
  const repeated = await fixture.search()("declined-again", { query: declinedName });
  assert.deepEqual((repeated.details as Record<string, unknown>).refused, [declinedName]);
  assert.deepEqual((repeated.details as Record<string, unknown>).alreadyActive, []);
  manager.reapply();
  assert.ok(requestedWrites.at(-1)!.every((name) => name !== declinedName), "no retained declaration request");

  // Mixed: an ordinary candidate activates and an already-active baseline
  // name stays already active beside the refusal, which is not an error.
  const mixed = await fixture.search()("mixed", { query: `WebSearch read ${declinedName}` });
  const mixedDetails = mixed.details as Record<string, unknown>;
  assert.equal(mixed.isError, false);
  assert.equal(mixedDetails.outcome, "activated");
  assert.deepEqual(mixedDetails.activated, ["WebSearch"]);
  assert.deepEqual(mixedDetails.alreadyActive, ["read"]);
  assert.deepEqual(mixedDetails.refused, [declinedName]);
  assert.ok(fixture.active().includes("WebSearch"));
  assert.ok(manager.toolCallAllowed("WebSearch"));
  assert.equal(manager.toolCallAllowed(declinedName), false);

  // Once the host accepts the name (for example a later launch that names it
  // in --tools), the same search activates it normally.
  fixture.pi.setActiveTools = hostSet;
  const accepted = await fixture.search()("accepted", { query: declinedName });
  assert.deepEqual((accepted.details as Record<string, unknown>).activated, [declinedName]);
  assert.deepEqual((accepted.details as Record<string, unknown>).refused, []);
  assert.ok(manager.toolCallAllowed(declinedName));
  const again = await fixture.search()("again", { query: declinedName });
  assert.deepEqual((again.details as Record<string, unknown>).alreadyActive, [declinedName]);
  assert.equal((again.details as Record<string, unknown>).outcome, "already-active");
});

test("#421 a previously accepted selection that Pi later declines is not retained as loaded", async () => {
  const fixture = hostFixture();
  const name = "mcp__docs__flip";
  // Loaded while its native exposure is deferred (Pi permits tool_search to
  // declare it); then the exposure becomes direct under an allowlist naming
  // no mcp__ entry, so Pi's own policy declines it.
  fixture.registerInactive(tool(name, "Search the flipping docs index.", { exposure: "deferred" }));
  const hostSet = fixture.pi.setActiveTools.bind(fixture.pi);
  let declining = false;
  // What the manager REQUESTED (before the host's policy filters it).
  const requestedWrites: string[][] = [];
  fixture.pi.setActiveTools = (names: string[]) => {
    requestedWrites.push([...names]);
    hostSet(declining ? names.filter((entry) => entry !== name) : names);
  };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);

  const accepted = await fixture.search()("accept", { query: name });
  assert.deepEqual((accepted.details as Record<string, unknown>).activated, [name]);
  assert.ok(manager.toolCallAllowed(name), "an accepted selection is callable");

  fixture.registerInactive(tool(name, "Search the flipping docs index.", { exposure: "direct" }));
  declining = true;
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "Pi declined the retained selection");
  assert.equal(manager.toolCallAllowed(name), false, "a declined selection grants no direct call");
  assert.equal(manager.toolCallAllowed(name, true), false, "a declined direct exposure is not script-callable either");
  const writesBefore = requestedWrites.length;
  manager.reapply();
  assert.ok(requestedWrites.length > writesBefore);
  assert.ok(!requestedWrites.at(-1)!.includes(name), "later writes no longer request the declined selection");

  const refused = await fixture.search()("refused", { query: name });
  const details = refused.details as Record<string, unknown>;
  assert.deepEqual(details.refused, [name]);
  assert.deepEqual(details.activated, []);
  assert.deepEqual(details.alreadyActive, []);
  assert.equal(details.outcome, "refused");

  // Pi accepting it again does not resurrect the dropped selection without a
  // new search; a search then loads it normally.
  declining = false;
  manager.reapply();
  assert.equal(fixture.active().includes(name), false, "a dropped selection needs tool_search again");
  assert.deepEqual(((await fixture.search()("again", { query: name })).details as Record<string, unknown>).activated, [name]);
  assert.ok(manager.toolCallAllowed(name));
});

test("#421 with deferred tools off, a base name Pi declines is reported refused and denied while nested codemode/deferred callability is preserved", async () => {
  const fixture = hostFixture();
  const declinedName = "mcp__docs__direct";
  const deferredName = "mcp__docs__deferred";
  fixture.registerInactive(tool(declinedName, "Search the direct docs index.", { exposure: "direct" }));
  fixture.registerInactive(tool(deferredName, "Search the deferred docs index.", { exposure: "deferred" }));
  const hostSet = fixture.pi.setActiveTools.bind(fixture.pi);
  const requestedWrites: string[][] = [];
  fixture.pi.setActiveTools = (names: string[]) => {
    requestedWrites.push([...names]);
    hostSet(names.filter((name) => name !== declinedName));
  };
  const manager = new DeferredToolManager(fixture.pi);
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity, undefined, false, false), true);

  // The full deferred-off base requests every authorized direct tool; Pi
  // declines the MCP one, so it is not loaded and the call gate denies it.
  assert.ok(requestedWrites.at(-1)!.includes(declinedName), "the deferred-off base requests the registered tool");
  assert.equal(fixture.active().includes(declinedName), false);
  assert.ok(fixture.active().includes("bash"), "ordinary base tools stay loaded");
  assert.equal(manager.toolCallAllowed(declinedName), false, "a declined base name grants no direct call");
  assert.ok(manager.toolCallAllowed("bash"));
  // Inactive nested codemode/deferred callability is unchanged.
  assert.equal(fixture.active().includes(deferredName), false);
  assert.ok(manager.toolCallAllowed(deferredName, true), "deferred exposure stays script-callable while inactive");
  assert.equal(manager.toolCallAllowed(deferredName), false, "an inactive deferred exposure is not directly callable");

  const refused = await fixture.search()("declined-off", { query: declinedName });
  const details = refused.details as Record<string, unknown>;
  assert.equal(refused.isError, true);
  assert.deepEqual(details.refused, [declinedName]);
  assert.deepEqual(details.alreadyActive, [], "a declined base name is never reported already active");
  assert.deepEqual(details.activated, []);
  manager.reapply();
  assert.equal(manager.toolCallAllowed(declinedName), false);
});

test("primary settings denials narrow the role everywhere and never cascade to the pre-role-deny executor authority (#434)", async () => {
  const denied = new Set<string>();
  const fixture = hostFixture();
  fixture.pi.registerTool(tool("DeferredRunner", "Run a deferred helper.", { exposure: "deferred" }));
  const manager = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, (name) => denied.has(name));
  manager.register();
  assert.equal(manager.sessionStart(fixture.sessionIdentity), true);
  const loaderDescription = () => (fixture.definitions.find((definition) => definition.name === "tool_search") as { description?: string }).description ?? "";

  // Before any denial the discovery surfaces list the otherwise-discoverable names.
  assert.match(manager.startupGuidance() ?? "", /"WebSearch"/);
  assert.match(manager.startupGuidance() ?? "", /"DeferredRunner"/);
  assert.match(loaderDescription(), /DeferredRunner.*WebSearch/);

  denied.add("bash");
  denied.add("DeferredRunner");
  denied.add("WebSearch");
  manager.reapply();

  // Declarations: the baseline shell and the deferred-exposure name are removed
  // while ordinary authorized baseline names stay declared.
  assert.equal(fixture.active().includes("bash"), false);
  assert.equal(fixture.active().includes("DeferredRunner"), false);
  assert.ok(fixture.active().includes("read"));
  assert.ok(fixture.active().includes("tool_search"));

  // Startup inventory and the tool_search description omit every denied name
  // while the remaining otherwise-discoverable candidates stay listed.
  assert.doesNotMatch(manager.startupGuidance() ?? "", /bash|DeferredRunner|WebSearch/);
  assert.match(manager.startupGuidance() ?? "", /SubtasksAdd|SubtasksInspect/);
  assert.doesNotMatch(loaderDescription(), /bash|DeferredRunner|WebSearch/);

  // Discovery eligibility and every actual invocation path: direct and nested.
  for (const name of denied) {
    assert.equal(manager.isToolDiscoveryEligible(name), false, name);
    assert.equal(manager.toolCallAllowed(name), false, `${name} direct`);
    assert.equal(manager.toolCallAllowed(name, true), false, `${name} nested`);
    const reason = manager.primaryRoleDenialReason(name) ?? "";
    assert.match(reason, /Top-level tools/, name);
    assert.match(reason, /was blocked\./, name);
    assert.equal((reason.match(/is denied for the primary agent/g) ?? []).length, 1, `${name} states the cause exactly once`);
  }
  assert.equal(manager.primaryRoleDenialReason("read"), undefined, "an unrelated name is never attributed to settings");

  // Independence: the executor base is the genuine pre-role-deny authority.
  for (const name of denied) assert.ok(manager.authorizedToolNames()?.includes(name), `${name} stays in the executor base`);

  // Exact-name search reports the settings denial; capability search finds nothing.
  const exact = await fixture.search()("deny-exact", { query: "WebSearch" });
  assert.equal(exact.isError, true);
  assert.equal((exact.details as { outcome?: string }).outcome, "denied");
  assert.match((exact.content as Array<{ text: string }>)[0]!.text, /Denied for the primary agent by review-gate settings/);
  assert.match((exact.content as Array<{ text: string }>)[0]!.text, /WebSearch/);
  assert.equal(fixture.active().includes("WebSearch"), false, "a denied exact-name search activates nothing");
  const capability = await fixture.search()("deny-capability", { query: "search the public web for sources" });
  assert.equal(capability.isError, false);
  assert.equal((capability.details as { outcome?: string }).outcome, "no-match");
  assert.equal(fixture.active().includes("WebSearch"), false);

  // Unchecking restores exactly the pre-deny state: baseline names are active
  // again and the deferred name is discoverable and activatable by a real search.
  denied.clear();
  manager.reapply();
  assert.ok(fixture.active().includes("bash"));
  assert.equal(manager.isToolDiscoveryEligible("WebSearch"), true);
  assert.ok((manager.startupGuidance() ?? "").includes("WebSearch"));
  assert.equal(manager.toolCallAllowed("bash"), true);
  const restored = await fixture.search()("deny-restored", { query: "WebSearch" });
  assert.deepEqual((restored.details as { activated: string[] }).activated, ["WebSearch"]);
  assert.ok(fixture.active().includes("WebSearch"));
});

test("the settings deny picker lists the pre-role-deny discoverable catalog and reading it activates nothing (#434)", () => {
  const denied = new Set(["bash", "WebSearch"]);
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, (name) => denied.has(name));
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const activeBefore = fixture.active();
  const choices = manager.toolDenyChoices();
  const names = choices.map((choice) => choice.name);
  // Checked rows stay reversible: every denied name is still offered.
  assert.ok(names.includes("bash"));
  assert.ok(names.includes("WebSearch"));
  assert.ok(names.includes("read"));
  assert.ok(choices.find((choice) => choice.name === "read")?.description, "canonical descriptions are carried for display");
  // The loader is never a candidate, and a globally removed name is not enumerated.
  assert.equal(names.includes("tool_search"), false);
  assert.equal(names.includes("disabled_private"), false);
  assert.deepEqual(fixture.active(), activeBefore, "reading the picker inventory activated nothing");

  // A feature-disabled name is globally forbidden and is not enumerated either.
  const featureOff = new DeferredToolManager(fixture.pi, () => "execute", (name) => name !== "WebSearch", undefined, () => false);
  featureOff.register();
  featureOff.sessionStart(fixture.sessionIdentity);
  assert.equal(featureOff.toolDenyChoices().some((choice) => choice.name === "WebSearch"), false);

  // GitRead is not a top-level candidate outside plan/research, but the primary
  // deny selector must still offer it in plan/research so a checked row is
  // reversible there.
  const planFixture = hostFixture();
  planFixture.pi.registerTool(tool(GIT_READ_TOOL_NAME, "Read structured git history."));
  const plan = new DeferredToolManager(planFixture.pi, () => "plan-research", () => true, undefined, (name) => name === GIT_READ_TOOL_NAME);
  plan.register();
  plan.sessionStart(planFixture.sessionIdentity);
  assert.ok(plan.toolDenyChoices().some((choice) => choice.name === GIT_READ_TOOL_NAME));
  assert.equal(planFixture.active().includes(GIT_READ_TOOL_NAME), false, "a denied GitRead is removed from the plan/research declaration");
  assert.equal(plan.toolCallAllowed(GIT_READ_TOOL_NAME), false);
});

test("the audit picker's runtime inventory adds the loader only when the runtime offers it (#536)", () => {
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => false);
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const activeBefore = fixture.active();
  const denyNames = manager.toolDenyChoices().map((choice) => choice.name);
  const audit = manager.toolAuditChoices();
  const auditNames = audit.map((choice) => choice.name);

  // The audit inventory is the SAME live catalog in the SAME order, plus the
  // genuinely offered loader; the deny inventory is unchanged and loader-free.
  assert.deepEqual(auditNames.filter((name) => name !== DEFERRED_TOOL_SEARCH_NAME), denyNames);
  assert.ok(auditNames.includes(DEFERRED_TOOL_SEARCH_NAME), auditNames.join(", "));
  assert.equal(denyNames.includes(DEFERRED_TOOL_SEARCH_NAME), false);
  assert.ok(audit.find((choice) => choice.name === DEFERRED_TOOL_SEARCH_NAME)?.description,
    "the loader row carries its live registry description");
  assert.deepEqual(fixture.active(), activeBefore, "reading either inventory activated nothing");

  // Availability is derived, never assumed: a loader Pi settings disabled is not
  // listed, while the ordinary catalog rows stay.
  const settingsOff = new DeferredToolManager(fixture.pi, () => "execute", (name) => name !== DEFERRED_TOOL_SEARCH_NAME, undefined, () => false);
  settingsOff.register();
  settingsOff.sessionStart(fixture.sessionIdentity);
  assert.equal(settingsOff.toolAuditChoices().some((choice) => choice.name === DEFERRED_TOOL_SEARCH_NAME), false);
  assert.ok(settingsOff.toolAuditChoices().some((choice) => choice.name === "read"));

  // A loader the live registry no longer provides is withdrawn from the audit
  // inventory too — the row is never fabricated from the name alone.
  fixture.removeFromRegistry(DEFERRED_TOOL_SEARCH_NAME);
  assert.equal(manager.toolAuditChoices().some((choice) => choice.name === DEFERRED_TOOL_SEARCH_NAME), false);
  assert.equal(manager.toolDenyChoices().some((choice) => choice.name === DEFERRED_TOOL_SEARCH_NAME), false);

  // A manager whose loader never registered, and one with no captured boundary,
  // list nothing more than the deny inventory (fail-closed, no invented row).
  const unregistered = hostFixture();
  const idle = new DeferredToolManager(unregistered.pi, () => "execute", () => true, undefined, () => false);
  idle.sessionStart(unregistered.sessionIdentity);
  assert.deepEqual(idle.toolAuditChoices().map((choice) => choice.name), idle.toolDenyChoices().map((choice) => choice.name));
  const noBoundary = new DeferredToolManager(hostFixture().pi, () => "execute", () => true, undefined, () => false);
  noBoundary.register();
  assert.deepEqual(noBoundary.toolAuditChoices(), []);
});

test("only an attributable primary deny relabels Pi's early not-found result; a frozen worker never relabels (#434)", () => {
  const denied = new Set(["bash"]);
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, (name) => denied.has(name));
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  const early = (name: string) => ({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: name,
    isError: true,
    content: [{ type: "text", text: `Tool ${name} not found` }],
  });

  const replacement = manager.clarifyPrimaryDenialResult(early("bash"));
  assert.ok(replacement, "the applied primary denial converts Pi's early not-found result");
  const text = (replacement.content as Array<{ text: string }>)[0]!.text;
  assert.match(text, /Tool bash not found/);
  assert.match(text, /it is unavailable in the current tool set/);
  assert.doesNotMatch(text, /never declares or loads it/);
  assert.match(text, /Top-level tools/);
  assert.match(text, /no operation was performed/);
  assert.match(text, /cannot bypass the denial/);

  // Pi 1.11's codemode answers for a script-only tool with other wording (#1249).
  const scriptOnly = (name: string, named = name) => ({
    ...early(name),
    content: [{ type: "text", text: `Tool ${named} is not available as a direct tool call: call it from a codemode script, as \`await tools.${named}(args)\`` }],
  });
  assert.deepEqual(manager.clarifyPrimaryDenialResult(scriptOnly("bash")), replacement, "both native answers get the same explanation");
  assert.equal(manager.clarifyPrimaryDenialResult(scriptOnly("read")), undefined, "an allowed tool keeps Pi's codemode advice");
  assert.equal(manager.clarifyPrimaryDenialResult(scriptOnly("bash", "read")), undefined, "an answer about another tool is never relabeled");

  // Never relabel an unrelated name, a different failure shape, or a wrapper's
  // own text that merely mentions the name.
  assert.equal(manager.clarifyPrimaryDenialResult(early("read")), undefined);
  assert.equal(manager.clarifyPrimaryDenialResult({ ...early("bash"), content: [{ type: "text", text: "bash failed: permission denied" }] }), undefined);
  assert.equal(manager.clarifyPrimaryDenialResult({ ...early("bash"), isError: false }), undefined);
  assert.equal(
    manager.clarifyPrimaryDenialResult({ ...early("bash"), toolName: "Wrapper", content: [{ type: "text", text: "Tool bash not found" }] }),
    undefined,
  );
  // A denied name that is not a live registered discovery candidate is never
  // attributed to the setting.
  fixture.removeFromRegistry("bash");
  assert.equal(manager.clarifyPrimaryDenialResult(early("bash")), undefined);

  // A frozen captured worker ceiling ignores live deny preferences entirely.
  fixture.pi.registerTool(tool("bash", "Execute a shell command."));
  const workerIdentity = {};
  const worker = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => true);
  worker.register();
  assert.equal(worker.sessionStart(workerIdentity, createExecutorToolCatalog(["read", "bash"], ["read", "bash"]), true), true);
  assert.equal(worker.clarifyPrimaryDenialResult(early("bash")), undefined, "a worker never relabels from live deny preferences");
  assert.ok(worker.toolCallAllowed("bash"), "captured worker authority is not narrowed by live deny preferences");
  assert.equal(worker.primaryRoleDenialReason("bash"), undefined);
});

test("a whole-query exact denied name takes precedence over overlapping allowed matches (#434)", async () => {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool(GIT_READ_TOOL_NAME, "Read structured git history."));
  const manager = new DeferredToolManager(
    fixture.pi,
    () => "plan-research",
    () => true,
    undefined,
    (name) => name === "read",
  );
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  // GitRead is visible and active here; "read" is denied and its exact name is also
  // a name term of GitRead, which previously selected GitRead instead.
  assert.ok(fixture.active().includes(GIT_READ_TOOL_NAME));
  const exact = await fixture.search()("denied-whole", { query: "read" });
  assert.equal(exact.isError, true);
  assert.equal((exact.details as { outcome?: string }).outcome, "denied");
  assert.deepEqual((exact.details as { denied: string[] }).denied, ["read"]);
  assert.deepEqual((exact.details as { activated: string[] }).activated, []);
  assert.deepEqual((exact.details as { matched: string[] }).matched, [], "an overlapping allowed name is never reported");
  assert.deepEqual((exact.details as { alreadyActive: string[] }).alreadyActive, []);
  assert.match((exact.content as Array<{ text: string }>)[0]!.text, /Denied for the primary agent by review-gate settings/);
});

test("a wrapper's recorded nested denied early-lookup is clarified while its own outcome is preserved (#434)", () => {
  const denied = new Set(["read"]);
  const fixture = hostFixture();
  const manager = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, (name) => denied.has(name));
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);

  const wrapper = {
    role: "toolResult",
    toolCallId: "wrap-1",
    toolName: "codemode",
    isError: true,
    content: [{ type: "text", text: "Error: Tool read not found" }],
    nestedCalls: { calls: [{ id: "wrap-1/1", name: "read", status: "error", error: "Tool read not found" }], complete: true },
  };
  const replacement = manager.clarifyPrimaryDenialResult(wrapper);
  assert.ok(replacement, "a recorded nested denied early-lookup is clarified");
  const blocks = replacement.content as Array<{ type: string; text: string }>;
  assert.equal(blocks[0]!.text, "Error: Tool read not found", "the wrapper's own outcome text is preserved verbatim");
  assert.equal(blocks.length, 2, "exactly one explanatory block is appended");
  assert.match(blocks[1]!.text, /nested tool call/);
  assert.match(blocks[1]!.text, /Top-level tools/);
  assert.equal(manager.clarifyPrimaryDenialResult(replacement), undefined, "clarification is idempotent");

  // Only a recorded nested call to a denied name counts: an allowed nested name
  // or a bare text mention with no host record is never relabeled.
  assert.equal(
    manager.clarifyPrimaryDenialResult({ ...wrapper, nestedCalls: { calls: [{ name: "read", status: "ok", error: "" }] } }),
    undefined,
  );
  assert.equal(
    manager.clarifyPrimaryDenialResult({ ...wrapper, nestedCalls: { calls: [{ name: "bash", status: "error", error: "Tool bash not found" }] } }),
    undefined,
  );
  assert.equal(
    manager.clarifyPrimaryDenialResult({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "Tool read not found" }] }),
    undefined,
  );
});

test("an executor's early unknown-tool result is explained from its captured catalog without deny attribution (#434)", () => {
  const fixture = hostFixture();
  const worker = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => true);
  worker.register();
  assert.equal(worker.sessionStart({}, createExecutorToolCatalog(["read"], ["read"]), true), true);

  const early = (name: string) => ({
    role: "toolResult",
    toolCallId: "worker-1",
    toolName: name,
    isError: true,
    content: [{ type: "text", text: `Tool ${name} not found` }],
  });
  const replacement = worker.clarifyExecutorMissingToolResult(early("WebSearch"));
  assert.ok(replacement, "a name outside the captured catalog is explained");
  const text = (replacement.content as Array<{ text: string }>)[0]!.text;
  assert.match(text, /captured tool permissions/);
  assert.match(text, /nothing was executed/);
  assert.doesNotMatch(text, /Top-level tools|settings deny|executor deny/i, "the worker never attributes the omission to a deny selector");

  // Pi 1.11's codemode answers for a script-only tool with other wording (#1249).
  const scriptOnly = (name: string) => ({
    ...early(name),
    content: [{ type: "text", text: `Tool ${name} is not available as a direct tool call: call it from a codemode script, as \`await tools.${name}(args)\`` }],
  });
  assert.deepEqual(worker.clarifyExecutorMissingToolResult(scriptOnly("WebSearch")), replacement, "both native answers get the same explanation");
  assert.equal(worker.clarifyExecutorMissingToolResult(scriptOnly("read")), undefined, "a captured tool keeps Pi's codemode advice");

  // A name inside the captured catalog is never relabeled, and the primary
  // (dynamic) boundary never uses the executor explanation.
  assert.equal(worker.clarifyExecutorMissingToolResult(early("read")), undefined);
  const primary = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => false);
  primary.register();
  primary.sessionStart({});
  assert.equal(primary.clarifyExecutorMissingToolResult(early("WebSearch")), undefined);
});

test("an executor refusal claims a captured-ceiling omission only for a name the ceiling truly omits (#434)", () => {
  const fixture = hostFixture();
  fixture.pi.registerTool(tool("DeferredCallee", "A deferred native callee.", { exposure: "deferred" }));
  const worker = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => true);
  worker.register();
  assert.equal(
    worker.sessionStart({}, createExecutorToolCatalog(["read", "DeferredCallee"], ["read"]), true),
    true,
    "an inactive native-callable ceiling name is a legitimate captured ceiling member",
  );

  // The ceiling genuinely omits this name: it gets the precise captured-permission
  // reason, with no settings attribution and no claim that declarations (which
  // tool_search can still change) are fixed.
  const omitted = worker.executorToolAuthorizationReason("WebSearch");
  assert.ok(omitted, "a name outside the captured catalog gets the precise reason");
  assert.match(omitted, /captured tool permissions/);
  assert.match(omitted, /nothing was executed/);
  assert.doesNotMatch(omitted, /Top-level tools|settings deny|executor deny|declarations are fixed/i);
  assert.match(worker.executorToolAuthorizationReason("WebSearch", true) ?? "", /nested tool call/);

  // An in-catalog name that is merely inactive keeps the generic live-boundary
  // wording: the frozen ceiling still contains it, so the refusal is never
  // attributed to a catalog omission. Its nested (script) path stays callable.
  assert.equal(worker.toolCallAllowed("DeferredCallee"), false, "an inactive ceiling name is not directly callable");
  assert.equal(worker.executorToolAuthorizationReason("DeferredCallee"), undefined);
  assert.equal(worker.toolCallAllowed("DeferredCallee", true), true);

  // A withdrawn (removed) ceiling name is still captured authority: the reason
  // stays generic rather than claiming the catalog omits it.
  fixture.removeFromRegistry("DeferredCallee");
  worker.reapply();
  assert.equal(worker.toolCallAllowed("DeferredCallee"), false, "a withdrawn name is not callable live");
  assert.equal(worker.executorToolAuthorizationReason("DeferredCallee"), undefined);

  // The loader is never a captured-ceiling name, and a dynamic top-level
  // boundary never uses this reason.
  assert.equal(worker.executorToolAuthorizationReason(DEFERRED_TOOL_SEARCH_NAME), undefined);
  const primary = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => false);
  primary.register();
  primary.sessionStart({});
  assert.equal(primary.executorToolAuthorizationReason("WebSearch"), undefined);

  // The matching early not-found clarification keeps the distinction and no
  // longer describes declarations as fixed.
  const clarified = worker.clarifyExecutorMissingToolResult({
    role: "toolResult",
    toolCallId: "worker-ceiling",
    toolName: "WebSearch",
    isError: true,
    content: [{ type: "text", text: "Tool WebSearch not found" }],
  });
  assert.ok(clarified, "a ceiling omission is still clarified from the captured catalog");
  assert.doesNotMatch((clarified.content as Array<{ text: string }>)[0]!.text, /declarations are fixed/i);
});

test("an executor's recorded nested early-lookup is explained even when the outer wrapper result succeeded (#434)", () => {
  const fixture = hostFixture();
  const worker = new DeferredToolManager(fixture.pi, () => "execute", () => true, undefined, () => true);
  worker.register();
  assert.equal(worker.sessionStart({}, createExecutorToolCatalog(["read"], ["read"]), true), true);

  const relay = {
    role: "toolResult",
    toolCallId: "relay-1",
    toolName: "prgNestedRelay",
    isError: false,
    content: [{ type: "text", text: "relay-ok: {}" }],
    nestedCalls: { calls: [{ id: "relay-1/1", name: "WebSearch", status: "error", error: "Tool WebSearch not found" }], complete: true },
  };
  const replacement = worker.clarifyExecutorMissingToolResult(relay);
  assert.ok(replacement, "a successful wrapper result still explains its failed nested early-lookup");
  const blocks = replacement.content as Array<{ type: string; text: string }>;
  assert.equal(blocks[0]!.text, "relay-ok: {}", "the wrapper's own success result is preserved verbatim");
  assert.match(blocks[1]!.text, /nested tool "WebSearch"/);
  assert.match(blocks[1]!.text, /captured tool permissions/);
  assert.doesNotMatch(blocks[1]!.text, /Top-level tools|settings deny|executor deny/i, "never attributes the omission to a deny selector");
  assert.equal(worker.clarifyExecutorMissingToolResult(replacement), undefined, "clarification is idempotent");

  // A nested name inside the captured catalog, a non-error nested status, and a
  // missing/foreign record are all left alone.
  assert.equal(
    worker.clarifyExecutorMissingToolResult({ ...relay, nestedCalls: { calls: [{ name: "read", status: "error", error: "Tool read not found" }] } }),
    undefined,
  );
  assert.equal(
    worker.clarifyExecutorMissingToolResult({ ...relay, nestedCalls: { calls: [{ name: "WebSearch", status: "ok", error: "" }] } }),
    undefined,
  );
  assert.equal(worker.clarifyExecutorMissingToolResult({ role: "toolResult", toolName: "X", isError: true, content: [{ type: "text", text: "Tool WebSearch not found" }] }), undefined);
});

test("role-denial reporting is restricted to the otherwise-discoverable pre-role-deny view (#434)", async () => {
  // Feature-disabled AND primary-denied: the global feature exclusion keeps the
  // capability absent, so no role-specific settings disclosure replaces its
  // existing no-match behavior or its native not-found result.
  const featureFixture = hostFixture();
  const feature = new DeferredToolManager(
    featureFixture.pi,
    () => "execute",
    (name) => name !== "WebSearch",
    undefined,
    (name) => name === "WebSearch",
  );
  feature.register();
  feature.sessionStart(featureFixture.sessionIdentity);
  assert.equal(feature.primaryRoleDenialReason("WebSearch"), undefined);
  const featureSearch = await featureFixture.search()("feature-denied", { query: "WebSearch" });
  assert.equal(featureSearch.isError, false);
  assert.equal((featureSearch.details as { outcome?: string }).outcome, "no-match");
  assert.equal(
    feature.clarifyPrimaryDenialResult({ role: "toolResult", toolName: "WebSearch", isError: true, content: [{ type: "text", text: "Tool WebSearch not found" }] }),
    undefined,
  );

  // Primary-denied write in plan/research: the mode ceiling already removes it, so
  // an exact search stays no-match and no name is reported or activated.
  const planFixture = hostFixture();
  const plan = new DeferredToolManager(planFixture.pi, () => "plan-research", () => true, undefined, (name) => name === "write");
  plan.register();
  plan.sessionStart(planFixture.sessionIdentity);
  assert.equal(plan.primaryRoleDenialReason("write"), undefined);
  const planSearch = await planFixture.search()("plan-denied", { query: "write" });
  assert.equal(planSearch.isError, false);
  assert.equal((planSearch.details as { outcome?: string }).outcome, "no-match");
  assert.deepEqual((planSearch.details as { matched: string[] }).matched, []);
  assert.deepEqual((planSearch.details as { activated: string[] }).activated, []);
  assert.equal(
    plan.clarifyPrimaryDenialResult({ role: "toolResult", toolName: "write", isError: true, content: [{ type: "text", text: "Tool write not found" }] }),
    undefined,
  );
});

test("an ineligible nested denial never suppresses a later attributable one in the same wrapper result (#434)", () => {
  const fixture = hostFixture();
  // WebSearch is feature-disabled AND primary-denied (so it is not otherwise
  // discoverable and must not be attributed to the settings selector); read is
  // primary-denied and otherwise discoverable.
  const manager = new DeferredToolManager(
    fixture.pi,
    () => "execute",
    (name) => name !== "WebSearch",
    undefined,
    (name) => name === "WebSearch" || name === "read",
  );
  manager.register();
  manager.sessionStart(fixture.sessionIdentity);
  assert.equal(manager.primaryRoleDenialReason("WebSearch"), undefined);
  assert.ok(manager.primaryRoleDenialReason("read"));

  const wrapper = {
    role: "toolResult",
    toolCallId: "multi-1",
    toolName: "prgNestedRelay",
    isError: false,
    content: [{ type: "text", text: "relay-ok: {}" }],
    nestedCalls: {
      calls: [
        { id: "multi-1/1", name: "WebSearch", status: "error", error: "Tool WebSearch not found" },
        { id: "multi-1/2", name: "read", status: "error", error: "Tool read not found" },
      ],
      complete: true,
    },
  };
  const replacement = manager.clarifyPrimaryDenialResult(wrapper);
  assert.ok(replacement, "the later attributable denial is still explained");
  const blocks = replacement.content as Array<{ type: string; text: string }>;
  assert.equal(blocks[0]!.text, "relay-ok: {}", "the wrapper's own outcome is preserved");
  assert.match(blocks[1]!.text, /"read"/);
  assert.match(blocks[1]!.text, /Top-level tools/);
  assert.doesNotMatch(blocks[1]!.text, /WebSearch/, "a globally excluded name is never attributed to the settings selector");
  assert.equal(manager.clarifyPrimaryDenialResult(replacement), undefined, "clarification stays idempotent");

  // Only the ineligible name recorded: nothing is attributed.
  assert.equal(
    manager.clarifyPrimaryDenialResult({ ...wrapper, nestedCalls: { calls: [wrapper.nestedCalls.calls[0]], complete: true } }),
    undefined,
  );
});
