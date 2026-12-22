import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import Module from "node:module";
import { ClaudeCliAdapter } from "../src/adapters/claude-cli";
import { CodexCliAdapter } from "../src/adapters/codex-cli";
import { effectiveReviewSettings, externalAgentCatalog, normalizeConfig, resolvedWorkerRoute, resolveReviewers, type ExternalAgentConfig, type ReviewGateConfig } from "../src/config";
import { createExecutorAdapter } from "../src/execution/adapters/factory";
import { validateSelection } from "../src/settings/validation";
import { validateScheduledTasks } from "../src/settings/scheduled-tasks";
import * as realExternalAgents from "../src/settings/external-agents";
const realCreator = realExternalAgents.selectExternalAgentCreation;

// Exercise selection/persistence with controlled definitions, plus the real
// creation form below to establish the complete menu-to-save path.
let creations: Array<ExternalAgentConfig | undefined> = [];
let useCreationForm = false;
const loader = Module as unknown as { _load: (request: string, ...args: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (request, ...args) {
  if (request === "./external-agents") return {
    ...realExternalAgents,
    async selectExternalAgentCreation(ui: import("../src/settings/ui").UiContext, draft: ReviewGateConfig) {
      if (useCreationForm) return realCreator(ui, draft);
      const created = creations.shift();
      if (created) assert.equal(Object.hasOwn(draft.externalAgents ?? {}, created.id), false);
      if (!created) return undefined;
      const { id, ...definition } = created;
      return externalAgentCatalog(normalizeConfig({ externalAgents: { [id]: definition } }))[0];
    },
  };
  return originalLoad.call(this, request, ...args);
};
const { registerReviewSettings } = require("../src/settings/command") as typeof import("../src/settings/command");
loader._load = originalLoad;

const definitions: ExternalAgentConfig[] = [
  { id: "codex", adapter: "codex-cli", command: process.execPath, model: "custom-codex", review: {}, execution: {} },
  { id: "claude", adapter: "claude-cli", command: process.execPath, model: "custom-claude", review: {}, execution: {} },
];

type Action = string | undefined | ((options: string[]) => string | undefined);
async function workspace(run: (path: string, config: ReviewGateConfig, original: string) => Promise<void>) {
  const dir = await mkdtemp(join(__dirname, "external-integration-"));
  try {
    const path = join(dir, "config.json");
    const original = JSON.stringify({ enabled: true, review: { primaryReviewers: [], subtaskReviewers: [] }, execution: { workerResources: {}, routes: { execute: [], research: [] } } });
    await writeFile(path, original);
    await run(path, normalizeConfig(JSON.parse(original)), original);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
async function menu(path: string, config: ReviewGateConfig, actions: Action[], beforeSave?: () => Promise<void>, inputs: string[] = [], notices: string[] = []) {
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  registerReviewSettings({ config, configPath: path, pi: {
    registerCommand(name: string, options: { handler: typeof handler }) {
      if (name === "review-settings") handler = options.handler;
    },
  } });
  assert.ok(handler);
  const warnings: string[] = [];
  await handler("", { scopedModels: [], ui: {
    async select(_title: string, options: string[]) {
      assert.ok(actions.length, `unexpected menu: ${_title}`);
      const action = actions.shift();
      const wanted = typeof action === "function" ? action(options) : action;
      if (wanted === undefined) return undefined;
      const selected = options.find((row) => row === wanted || row.trimStart().startsWith(wanted + " "));
      assert.ok(selected, `missing ${wanted}: ${options.join(" | ")}`);
      if (wanted === "Save changes") await beforeSave?.();
      return selected;
    },
    async input() {
      assert.ok(inputs.length, "unexpected text field");
      return inputs.shift();
    },
    notify(message: string, kind: string) {
      assert.notEqual(kind, "error", message);
      notices.push(message);
      if (kind === "warning") warnings.push(message);
    },
  } });
  assert.equal(actions.length, 0);
  assert.equal(inputs.length, 0);
  return warnings;
}
const createBoth: Action[] = ["External workers", "Create worker", "Create worker", "Back"];
const selectExplicitly: Action[] = [
  "Worker resources", "Add worker resource", "codex [codex-cli]", "1  current",
  "Add worker resource", "claude [claude-cli]", "1  current", "Back",
  "Reviewers", "Primary reviewers", "codex [codex-cli] ✗", "claude [claude-cli] ✗", "Back",
  "Subtask reviewers", "claude [claude-cli] ✗", "codex [codex-cli] ✗", "Back", "Back",
];

test("created definitions resolve for explicit resources and both reviewer layers before Save, then reload", async () => {
  await workspace(async (path, config, original) => {
    const activeBefore = structuredClone(config);
    creations = structuredClone(definitions);
    await menu(path, config, [...createBoth, ...selectExplicitly, "Save changes"], async () => {
      assert.deepEqual(config, activeBefore);
      assert.equal(await readFile(path, "utf8"), original);
    });
    const reloaded = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.deepEqual(config, reloaded);
    assert.equal(reloaded.externalAgents!.codex.model, "custom-codex");
    assert.equal(reloaded.externalAgents!.claude.model, "custom-claude");
    assert.deepEqual(reloaded.execution!.workerResources, {
      "external-codex": { selection: { source: "external", id: "codex" }, maxConcurrent: 1 },
      "external-claude": { selection: { source: "external", id: "claude" }, maxConcurrent: 1 },
    });
    // Each explicit Add inserts its entry at slot 1 (#370), so the later
    // claude add leads both role routes.
    for (const role of ["execute", "research"] as const) assert.deepEqual(reloaded.execution!.routes![role], [
      { resourceId: "external-claude", thinkingLevel: undefined }, { resourceId: "external-codex", thinkingLevel: undefined },
    ]);
    assert.deepEqual(effectiveReviewSettings(reloaded).primaryReviewers, [{ source: "external", id: "codex" }, { source: "external", id: "claude" }]);
    assert.deepEqual(effectiveReviewSettings(reloaded).subtaskReviewers, [{ source: "external", id: "claude" }, { source: "external", id: "codex" }]);
  });
});

test("creation alone persists definitions without activating resources, routes, or reviewers", async () => {
  await workspace(async (path, config) => {
    creations = structuredClone(definitions);
    await menu(path, config, [...createBoth, "Save changes"]);
    const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.deepEqual(Object.keys(saved.externalAgents!).sort(), ["claude", "codex"]);
    assert.deepEqual(saved.execution!.workerResources, {});
    assert.deepEqual(saved.execution!.routes, { execute: [], research: [] });
    assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, []);
    assert.deepEqual(effectiveReviewSettings(saved).subtaskReviewers, []);
  });
});

for (const cancel of ["Cancel", undefined]) test(`root ${cancel ?? "Escape"} never writes the file; Escape applies session-only`, async () => {
  await workspace(async (path, config, original) => {
    const activeBefore = structuredClone(config);
    creations = structuredClone(definitions);
    await menu(path, config, [...createBoth, ...selectExplicitly, cancel]);
    assert.equal(await readFile(path, "utf8"), original);
    if (cancel === "Cancel") {
      // Explicit Cancel discards every staged change.
      assert.deepEqual(config, activeBefore);
      return;
    }
    // Issue #294: root Escape applies the staged settings to the live config
    // without writing the file.
    assert.equal(config.externalAgents!.codex.model, "custom-codex");
    assert.equal(config.externalAgents!.claude.model, "custom-claude");
    assert.deepEqual(config.execution!.workerResources, {
      "external-codex": { selection: { source: "external", id: "codex" }, maxConcurrent: 1 },
      "external-claude": { selection: { source: "external", id: "claude" }, maxConcurrent: 1 },
    });
    // Each explicit Add inserts its entry at slot 1 (#370), so the later
    // claude add leads both role routes.
    for (const role of ["execute", "research"] as const) assert.deepEqual(config.execution!.routes![role], [
      { resourceId: "external-claude", thinkingLevel: undefined }, { resourceId: "external-codex", thinkingLevel: undefined },
    ]);
    assert.deepEqual(effectiveReviewSettings(config).primaryReviewers, [{ source: "external", id: "codex" }, { source: "external", id: "claude" }]);
    assert.deepEqual(effectiveReviewSettings(config).subtaskReviewers, [{ source: "external", id: "claude" }, { source: "external", id: "codex" }]);
  });
});

for (const selected of [false, true]) test(`missing application CLIs save with warnings (${selected ? "selected" : "inactive"}) and strict validation remains blocking`, async () => {
  await workspace(async (path, config) => {
    const previousPath = process.env.PATH;
    // Empty PATH deterministically makes a default CLI unavailable. The
    // configured absolute CLI is also absent. Neither is invoked.
    process.env.PATH = "";
    try {
      creations = definitions.map((definition, index) => ({ ...definition, command: index === 0 ? undefined : join(__dirname, "missing-claude") }));
      const warnings = await menu(path, config, [...createBoth, ...(selected ? selectExplicitly : []), "Save changes"]);
      assert.equal(warnings.length, 2);
      for (const warning of warnings) assert.match(warning, /cannot run until its (Codex|Claude) binary is installed and available/);
      const reloaded = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
      assert.deepEqual(reloaded, config);
      if (selected) {
        assert.match((await validateSelection(reloaded.execution!.workerResources!, effectiveReviewSettings(reloaded).primaryReviewers, reloaded, []))!, /executable is unavailable/);
        const scheduled = { task: { enabled: true, name: "Task", cron: "0 * * * *", instructions: "Do work", workspace: __dirname, kind: "execute" as const, workerResourceId: "external-codex", review: { mode: "selected" as const, reviewers: [{ source: "external" as const, id: "claude" }] } } };
        assert.match((await validateScheduledTasks(scheduled, reloaded.execution!.workerResources!, reloaded, []))!, /executable is unavailable/);
        const scheduleWarnings = new Set<string>();
        assert.equal(await validateScheduledTasks(scheduled, reloaded.execution!.workerResources!, reloaded, [], undefined, { allowMissingApplicationCli: true, warnings: scheduleWarnings }), undefined);
        assert.equal(scheduleWarnings.size, 2);
        // Persist an actual scheduled override through the same root Save.
        reloaded.scheduledTasks = scheduled;
        await writeFile(path, JSON.stringify(reloaded));
        const savedWarnings = await menu(path, reloaded, ["Save changes"]);
        assert.equal(savedWarnings.length, 2);
        assert.deepEqual(normalizeConfig(JSON.parse(await readFile(path, "utf8"))).scheduledTasks, normalizeConfig(reloaded).scheduledTasks);
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});

test("unrelated root Save preserves untouched and concurrent latest native legacy fields", async () => {
  await workspace(async (path, config) => {
    const legacy = { adapter: "claude-cli", command: process.execPath, model: "opus", args: ["--effort=high", "literal-secret"],
      execution: { args: ["--effort=low", "--effort=max"], protocol: "pi-review-executor-jsonl-v1" }, review: {} };
    Object.assign(config, normalizeConfig({ ...config, externalAgents: { untouched: legacy } }));
    await writeFile(path, JSON.stringify(config));
    const opening = structuredClone(config.externalAgents!.untouched);
    await menu(path, config, ["Save changes"], async () => {
      const latest = JSON.parse(await readFile(path, "utf8"));
      latest.externalAgents.concurrent = { ...legacy, model: "latest-pinned", reasoningEffort: "default" };
      await writeFile(path, JSON.stringify(latest));
    });
    assert.deepEqual(config.externalAgents!.untouched, opening);
    const expected = normalizeConfig({ externalAgents: { concurrent: { ...legacy, model: "latest-pinned", reasoningEffort: "default" } } });
    assert.deepEqual(config.externalAgents!.concurrent, expected.externalAgents!.concurrent);
    assert.deepEqual(normalizeConfig(JSON.parse(await readFile(path, "utf8"))), config);
  });
});

test("save policy still blocks invalid role references and missing generic/binary executables", async () => {
  for (const adapter of ["generic-cli", "run-as-binary"] as const) {
    const config = normalizeConfig({ enabled: true, externalAgents: { other: {
      adapter, command: join(__dirname, "missing-other"), review: adapter === "run-as-binary" ? { protocol: "pi-reviewer-json-v1" } : {},
      ...(adapter === "run-as-binary" ? { execution: { protocol: "pi-review-executor-jsonl-v1" } } : {}),
    } } });
    const policy = { allowMissingApplicationCli: true, warnings: new Set<string>() };
    assert.match((await validateSelection({}, [{ source: "external", id: "other" }], config, [], [], [], policy))!, /executable is unavailable/);
    if (adapter === "run-as-binary") {
      const resources = { other: { selection: { source: "external" as const, id: "other" }, maxConcurrent: 1 } };
      assert.match((await validateSelection(resources, [], config, [], [], [], policy))!, /executable is unavailable/);
      assert.match((await validateSelection(resources, [], config, [], [], [{ resourceId: "other" }], policy))!, /not research-capable/);
    }
    assert.equal(policy.warnings.size, 0);
  }
  const config = normalizeConfig({ externalAgents: { exec: { adapter: "codex-cli", execution: {} } } });
  assert.match((await validateSelection({}, [{ source: "external", id: "exec" }], config, [], [], [], { allowMissingApplicationCli: true }))!, /External reviewer is unavailable/);
  assert.match((await validateSelection({}, [{ source: "external", id: "missing" }], config, [], [], [], { allowMissingApplicationCli: true }))!, /External reviewer is unavailable/);
  assert.match((await validateSelection({}, [{ source: "external", id: "missing" }, { source: "external", id: "missing" }], config, [], [], [], { allowMissingApplicationCli: true }))!, /Duplicate enabled reviewer/);
});

test("real creation forms share the resource/reviewer draft and persist advanced fields", async () => {
  await workspace(async (path, config, original) => {
    const activeBefore = structuredClone(config);
    const previousPath = process.env.PATH;
    process.env.PATH = "";
    useCreationForm = true;
    try {
      const warnings = await menu(path, config, [
        "External workers", "Create worker", "Codex (codex-cli)", "Identifier:", "Roles:", "Execution and review",
        "Shared model:", "GPT-6.1-Sol", "Shared reasoning:", "High",
        "Advanced review overrides", "Timeout (ms):", "Back", "Create",
        "Create worker", "Claude Code (claude-cli)", "Identifier:", "Roles:", "Execution and review",
        "Create", "Back",
        ...selectExplicitly, "Save changes",
      ], async () => {
        assert.deepEqual(config, activeBefore);
        assert.equal(await readFile(path, "utf8"), original);
      }, ["codex", "60000", "claude"]);
      assert.equal(warnings.length, 2);
      const reloaded = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
      assert.deepEqual(config, reloaded);
      assert.deepEqual(reloaded.externalAgents!.codex.args, []);
      assert.equal(reloaded.externalAgents!.codex.reasoningEffort, "high");
      // GUI-created definitions carry no environment data: the menus expose
      // no env controls, so nothing is staged for a fresh definition.
      assert.equal(reloaded.externalAgents!.codex.env, undefined);
      assert.equal(reloaded.externalAgents!.codex.review!.timeoutMs, 60000);
      assert.equal(reloaded.externalAgents!.claude.command, "claude");
      assert.deepEqual(Object.keys(reloaded.execution!.workerResources!).sort(), ["external-claude", "external-codex"]);
      assert.equal(effectiveReviewSettings(reloaded).primaryReviewers.length, 2);
      assert.equal(effectiveReviewSettings(reloaded).subtaskReviewers.length, 2);
    } finally {
      useCreationForm = false;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});

for (const { model, label, effort, effortLabel } of [
  { model: "gpt-6.2-sol", label: "GPT-6.2-Sol", effort: "high", effortLabel: "High" },
  { model: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "persistent", effortLabel: "Persistent" },
]) {
  test(`guided Codex worker Save/reload launches ${model} with ${effort}`, async () => {
    await workspace(async (path, config) => {
      const selection = { source: "external", id: "codex" } as const;
      Object.assign(config, normalizeConfig({
        ...config,
        externalAgents: { codex: { adapter: "codex-cli", model: "gpt-6.1-sol", review: {}, execution: {} } },
        execution: {
          workerResources: { runner: { selection, maxConcurrent: 2 } },
          routes: { execute: [{ resourceId: "runner" }], research: [] },
        },
      }));
      const original = JSON.stringify(config);
      await writeFile(path, original);
      const opening = structuredClone(config);
      await menu(path, config, [
        "External workers", "codex [codex-cli]", "Shared model:", label,
        "Advanced execution overrides", "Reasoning:", effortLabel, "Back",
        "Apply edit", "Back", "Save changes",
      ], async () => {
        assert.equal(await readFile(path, "utf8"), original);
        assert.deepEqual(config, opening);
      });
      const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
      assert.deepEqual(config, saved);
      assert.equal(saved.externalAgents!.codex.model, model);
      assert.equal(saved.externalAgents!.codex.reasoningEffort, undefined);
      assert.deepEqual(saved.externalAgents!.codex.review, opening.externalAgents!.codex.review);
      assert.equal(saved.externalAgents!.codex.execution!.model, undefined);
      assert.equal(saved.externalAgents!.codex.execution!.reasoningEffort, effort);
      assert.equal(saved.externalAgents!.codex.command, "codex");
      assert.deepEqual(effectiveReviewSettings(saved), effectiveReviewSettings(opening));
      assert.deepEqual(resolvedWorkerRoute(saved, "execute"), [
        { entryId: "runner", selection, maxConcurrent: 2 },
      ]);
      assert.deepEqual(saved.execution!.workerResources, opening.execution!.workerResources);
      assert.deepEqual(saved.execution!.routes, opening.execution!.routes);

      // Substitute only the executable and its test script, not the model or
      // effort, after the save. Node provides portable, owned stdio transport
      // for the real Codex worker adapter without invoking a provider.
      const dir = join(path, "..");
      const program = join(dir, "fake-codex-app-server.cjs");
      const capture = join(dir, "codex-calls.jsonl");
      await writeFile(program, [
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const capture = ${JSON.stringify(capture)};`,
        "const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');",
        "fs.writeFileSync(capture, JSON.stringify(process.argv.slice(2)) + '\\n');",
        "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const { id, method, params } = JSON.parse(line);",
        "  fs.appendFileSync(capture, line + '\\n');",
        "  if (method === 'initialize') send({ id, result: {} });",
        "  if (method === 'thread/start') send({ id, result: { thread: { id: 'thread' } } });",
        "  if (method === 'turn/start') {",
        "    send({ id, result: { turn: { id: 'turn' } } });",
        "    send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });",
        "  }",
        "});",
      ].join("\n"));
      const worker = saved.externalAgents!.codex;
      worker.command = process.execPath;
      worker.args = [program];
      const adapter = createExecutorAdapter(saved, resolvedWorkerRoute(saved, "execute")[0]!.selection);
      let startedPid: number | undefined;
      let exitedPid: number | undefined;
      const turn = await adapter.run({
        cwd: dir, prompt: "worker prompt", artifactDir: dir, turn: 1,
        signal: AbortSignal.timeout(15_000),
        onProcessStart: ({ pid }) => { startedPid = pid; },
        onProcessExit: ({ pid }) => { exitedPid = pid; },
      });
      assert.ok(startedPid);
      assert.equal(exitedPid, startedPid, "owned app-server child and pipes closed");
      assert.equal(turn.failure, undefined);
      assert.equal(turn.code, 0);
      const [argv, ...rpc] = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(argv, ["-c", `model_reasoning_effort="${effort}"`, "app-server", "--listen", "stdio://"]);
      for (const method of ["thread/start", "turn/start"]) {
        const call = rpc.find((record) => record.method === method);
        assert.equal(call?.params.model, model, method);
        assert.equal(call?.params.approvalPolicy, "never", method);
      }
      assert.equal(rpc.find((record) => record.method === "thread/start")?.params.sandbox, "workspace-write");
    });
  });
}

const fable52Efforts = [
  { choice: "Extra High (xhigh)", display: "Extra High (xhigh)", effort: "xhigh" },
  { choice: "Max", display: "Max", effort: "max" },
  { choice: "CLI default", display: "CLI default", effort: "default" },
] as const;

for (const { choice, display, effort } of fable52Efforts) {
  test(`registered settings edit an existing Fable 5.1 definition to Fable 5.2 with ${display} and the real Claude adapter forwards the model${effort === "default" ? " without effort" : ` and ${effort}`}`, async (t) => {
    await workspace(async (path, config) => {
      // Seed an already-saved Claude definition: Fable 5.1 with delegated CLI
      // effort, both roles, and both reviewer layers already authorized.
      Object.assign(config, normalizeConfig({
        ...config,
        externalAgents: { fable: { adapter: "claude-cli", model: "claude-fable-5-1", reasoningEffort: "default", execution: {}, review: {} } },
        review: { ...config.review, primaryReviewers: [{ source: "external", id: "fable" }], subtaskReviewers: [{ source: "external", id: "fable" }] },
      }));
      const original = JSON.stringify(config);
      await writeFile(path, original);
      const activeBefore = structuredClone(config);
      const rolesBefore = {
        execution: structuredClone(config.externalAgents!.fable.execution),
        review: structuredClone(config.externalAgents!.fable.review),
      };

      // Real registered /review-settings edit of the EXISTING definition — no
      // creation form — then Apply and the root persistent Save.
      await menu(path, config, [
        "External workers", "fable [claude-cli]",
        (options) => {
          assert.ok(options.includes("Shared model: claude-fable-5-1"), options.join(" | "));
          assert.ok(options.includes("Shared reasoning: CLI default"), options.join(" | "));
          return "Shared model:";
        },
        "Fable 5.2 (claude-fable-5-2)",
        "Shared reasoning:", choice,
        "Apply edit", "Back",
        "Save changes",
      ], async () => {
        assert.deepEqual(config, activeBefore);
        assert.equal(await readFile(path, "utf8"), original);
      });
      const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
      assert.deepEqual(config, saved);
      assert.equal(saved.externalAgents!.fable.model, "claude-fable-5-2");
      assert.equal(saved.externalAgents!.fable.reasoningEffort, effort);
      assert.deepEqual(saved.externalAgents!.fable.execution, rolesBefore.execution);
      assert.deepEqual(saved.externalAgents!.fable.review, rolesBefore.review);
      assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, [{ source: "external", id: "fable" }]);
      assert.deepEqual(effectiveReviewSettings(saved).subtaskReviewers, [{ source: "external", id: "fable" }]);

      // Reopen the saved definition, verify the exact saved labels and that the
      // new model offers only its five native levels plus CLI default.
      const opening = structuredClone(config);
      await menu(path, config, [
        "External workers", "fable [claude-cli]",
        (options) => {
          assert.ok(options.includes("Shared model: claude-fable-5-2"), options.join(" | "));
          assert.ok(options.includes(`Shared reasoning: ${display}`), options.join(" | "));
          return "Shared reasoning:";
        },
        (options) => {
          assert.deepEqual(options, [
            "CLI default (no app-owned effort flag)", "Low", "Medium", "High", "Extra High (xhigh)", "Max",
          ]);
          return undefined;
        },
        "Cancel", "Back", "Cancel",
      ]);
      assert.deepEqual(config, opening);

      // The recording executable below is a POSIX .mjs fixture spawned
      // directly; settings persistence above is platform-independent, while
      // argv forwarding is verified only on POSIX runs rather than claiming
      // Windows coverage.
      if (process.platform === "win32") {
        t.skip("POSIX executable fixture: Claude adapter argv forwarding is not verified on Windows");
        return;
      }

      const dir = join(path, "..");
      const argvPath = join(dir, "fable-argv.json");
      const commandPath = join(dir, "fake-fable-claude.mjs");
      const reviewJson = JSON.stringify({ verdict: "pass", summary: "fable ok", guidance: null, findings: [], error: null });
      await writeFile(commandPath, [
        "#!/usr/bin/env node",
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));`,
        "process.stdin.resume();",
        `process.stdin.on('end',()=>process.stdout.write(JSON.stringify({type:'result',result:${JSON.stringify(reviewJson)},usage:{input_tokens:1,output_tokens:2}})));`,
      ].join("\n"), "utf8");
      await chmod(commandPath, 0o755);

      const reviewer = resolveReviewers(saved).reviewers[0]!;
      if (reviewer.adapter !== "claude-cli") throw new Error(`expected Claude reviewer, got ${reviewer.adapter}`);
      assert.deepEqual(reviewer.args, effort === "default" ? [] : ["--effort", effort]);
      const result = await new ClaudeCliAdapter({ ...reviewer, command: commandPath }).run({
        id: reviewer.id, cwd: dir, prompt: "review", bundleDir: dir, timeoutMs: 15000,
      });
      assert.equal(result.verdict, "pass");
      const argv: string[] = JSON.parse(await readFile(argvPath, "utf8"));
      assert.equal(argv[argv.indexOf("--model") + 1], "claude-fable-5-2");
      if (effort === "default") {
        assert.equal(argv.includes("--effort"), false);
      } else {
        assert.equal(argv[argv.indexOf("--effort") + 1], effort);
        assert.equal(argv.filter((token) => token === "--effort").length, 1);
      }
    });
  });
}

// Issue #1247: one stand-in for both CLIs in both roles. It records what the
// real adapters launch; it is not evidence that a provider accepts the model.
const ROLE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const record = (entry) => fs.appendFileSync(process.env.ROLE_CLI_CAPTURE, JSON.stringify(entry) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const review = JSON.stringify({ verdict: "pass", summary: "ok", guidance: null, findings: [], error: null });
const lines = (handle) => require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => handle(JSON.parse(line)));
record({ argv });
if (argv[0] === "exec") {
  fs.writeFileSync(argv[argv.indexOf("--output-last-message") + 1], review);
  send({ type: "item.completed", item: { type: "agent_message", text: review } });
} else if (argv.includes("app-server")) {
  lines(({ id, method, params }) => {
    record({ method, params });
    if (method === "initialize") send({ id, result: {} });
    if (method === "thread/start") send({ id, result: { thread: { id: "thread" } } });
    if (method === "turn/start") {
      send({ id, result: { turn: { id: "turn" } } });
      send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
    }
  });
} else if (argv.includes("--print")) {
  process.stdin.resume().on("end", () => send({ type: "result", result: review, usage: {} }));
} else {
  lines((message) => {
    if (message.type === "control_request") {
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [] } } });
    } else if (message.type === "user") {
      send({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "session", user_message_uuid: message.uuid, usage: {} });
    }
  });
}
`;

type RoleModel = { model: string; label: string; effort?: string; effortLabel?: string };
const roleModelCases: Array<{
  adapter: "claude-cli" | "codex-cli"; opening: string; shared?: RoleModel; review?: RoleModel; execution?: RoleModel;
}> = [
  { adapter: "claude-cli", opening: "claude-opus-5-5", shared: { model: "claude-opus-5-6", label: "Opus 5.6" } },
  { adapter: "claude-cli", opening: "claude-sonnet-5-5", shared: { model: "claude-sonnet-5-6", label: "Sonnet 5.6", effort: "max", effortLabel: "Max" } },
  { adapter: "claude-cli", opening: "claude-opus-5-5",
    review: { model: "claude-opus-5-6", label: "Opus 5.6", effort: "xhigh", effortLabel: "Extra High (xhigh)" },
    execution: { model: "claude-sonnet-5-6", label: "Sonnet 5.6", effort: "low", effortLabel: "Low" } },
  { adapter: "claude-cli", opening: "claude-opus-5-5",
    review: { model: "claude-sonnet-5-6", label: "Sonnet 5.6" },
    execution: { model: "claude-opus-5-6", label: "Opus 5.6", effort: "max", effortLabel: "Max" } },
  { adapter: "claude-cli", opening: "claude-haiku-4-5", shared: { model: "claude-haiku-5-5", label: "Haiku 5.5", effort: "high", effortLabel: "High" } },
  { adapter: "claude-cli", opening: "claude-opus-5-5",
    review: { model: "claude-haiku-5-5", label: "Haiku 5.5", effort: "low", effortLabel: "Low" },
    execution: { model: "claude-sonnet-5-6", label: "Sonnet 5.6" } },
  { adapter: "claude-cli", opening: "claude-opus-5-5",
    review: { model: "claude-opus-5-6", label: "Opus 5.6" },
    execution: { model: "claude-haiku-5-5", label: "Haiku 5.5", effort: "max", effortLabel: "Max" } },
  { adapter: "codex-cli", opening: "gpt-6.1-sol", shared: { model: "gpt-6.3-astra", label: "GPT-6.3-Astra" } },
  { adapter: "codex-cli", opening: "gpt-6.1-sol",
    review: { model: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "ultra", effortLabel: "Ultra — automatic task delegation" },
    execution: { model: "gpt-6.2-sol", label: "GPT-6.2-Sol", effort: "high", effortLabel: "High" } },
  { adapter: "codex-cli", opening: "gpt-6.1-sol",
    review: { model: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    execution: { model: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "max", effortLabel: "Max" } },
];

for (const { adapter, opening, shared, review, execution } of roleModelCases) {
  const title = shared ? `shared ${shared.model}` : `review ${review!.model} and execution ${execution!.model}`;
  test(`${adapter}: ${title} survives Save and reopen and reaches both roles`, async (t) => {
    await workspace(async (path, config) => {
      const selection = { source: "external", id: "worker" } as const;
      Object.assign(config, normalizeConfig({
        ...config,
        externalAgents: { worker: { adapter, model: opening, review: {}, execution: {} } },
        execution: { workerResources: { runner: { selection, maxConcurrent: 1 } }, routes: { execute: [{ resourceId: "runner" }], research: [] } },
        review: { ...config.review, primaryReviewers: [selection], subtaskReviewers: [selection] },
      }));
      await writeFile(path, JSON.stringify(config));
      const pick = (scope: string, choice: RoleModel): Action[] => [
        `${scope}odel:`, choice.label, ...(choice.effortLabel ? [`${scope === "M" ? "R" : "Shared r"}easoning:`, choice.effortLabel] : []),
      ];
      const worker = `worker [${adapter}]`;
      await menu(path, config, [
        "External workers", worker,
        ...(shared ? pick("Shared m", shared) : []),
        ...(review ? ["Advanced review overrides", ...pick("M", review), "Back"] : []),
        ...(execution ? ["Advanced execution overrides", ...pick("M", execution), "Back"] : []),
        "Apply edit", "Back", "Save changes",
      ]);
      const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
      const definition = saved.externalAgents!.worker;
      assert.equal(definition.model, shared?.model ?? opening);
      assert.equal(definition.review!.model, review?.model);
      assert.equal(definition.execution!.model, execution?.model);

      // Reopen from disk: every scope shows what was chosen.
      const shows = (label: string, next: string): Action => (options) => {
        assert.ok(options.includes(label), `${label}: ${options.join(" | ")}`);
        return next;
      };
      const roleRow = (choice?: RoleModel) => `Model: ${choice?.model ?? "inherit shared"}`;
      await menu(path, structuredClone(saved), [
        "External workers", worker,
        shows(`Shared model: ${shared?.model ?? opening}`, "Advanced review overrides"), shows(roleRow(review), "Back"),
        "Advanced execution overrides", shows(roleRow(execution), "Back"),
        "Cancel", "Back", "Cancel",
      ]);

      if (process.platform === "win32") {
        t.skip("POSIX executable fixture: adapter dispatch is not verified on Windows");
        return;
      }
      const dir = join(path, "..");
      const capture = join(dir, "calls.jsonl");
      definition.command = join(dir, "role-cli.cjs");
      definition.env = { ROLE_CLI_CAPTURE: capture };
      await writeFile(definition.command, ROLE_CLI);
      await chmod(definition.command, 0o755);
      const calls = async () => {
        const entries = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        await rm(capture);
        return { argv: entries[0].argv as string[], rpc: entries.slice(1) };
      };
      const assertEffort = (argv: string[], effort?: string) => {
        const flag = adapter === "claude-cli" ? "--effort" : "-c";
        assert.deepEqual(argv.flatMap((token, index) => token === flag ? [argv[index + 1]] : []),
          effort ? [adapter === "claude-cli" ? effort : `model_reasoning_effort="${effort}"`] : []);
      };

      const expectedReview = review ?? shared!;
      for (const layer of ["primary", "subtask"] as const) {
        const reviewer = resolveReviewers(saved, undefined, layer).reviewers[0]!;
        const reviewAdapter = reviewer.adapter === "claude-cli" ? new ClaudeCliAdapter(reviewer)
          : reviewer.adapter === "codex-cli" ? new CodexCliAdapter(reviewer) : assert.fail(reviewer.adapter);
        const result = await reviewAdapter.run({ id: reviewer.id, cwd: dir, prompt: "review", bundleDir: dir, timeoutMs: 15_000 });
        assert.equal(result.verdict, "pass", result.summary);
        const { argv } = await calls();
        assert.deepEqual(argv.flatMap((token, index) => token === "--model" ? [argv[index + 1]] : []), [expectedReview.model], layer);
        assertEffort(argv, expectedReview.effort);
      }

      const expectedExecution = execution ?? shared!;
      const turn = await createExecutorAdapter(saved, resolvedWorkerRoute(saved, "execute")[0]!.selection).run({
        cwd: dir, prompt: "work", artifactDir: dir, turn: 1, signal: AbortSignal.timeout(15_000),
      });
      assert.equal(turn.failure, undefined);
      const { argv, rpc } = await calls();
      assertEffort(argv, expectedExecution.effort);
      if (adapter === "claude-cli") {
        assert.deepEqual(argv.flatMap((token, index) => token === "--model" ? [argv[index + 1]] : []), [expectedExecution.model]);
      } else for (const method of ["thread/start", "turn/start"]) {
        assert.equal(rpc.find((call) => call.method === method)?.params.model, expectedExecution.model, method);
      }
    });
  });
}

for (const availableOnDisk of [true, false]) test(`warnings reflect the saved latest catalog (available: ${availableOnDisk})`, async () => {
  await workspace(async (path, config) => {
    const missing = join(__dirname, "missing", "codex");
    Object.assign(config, normalizeConfig({
      ...config,
      externalAgents: { existing: { adapter: "codex-cli", command: availableOnDisk ? missing : process.execPath, execution: {}, review: {} } },
      execution: { ...config.execution, workerResources: { existing: { selection: { source: "external", id: "existing" }, maxConcurrent: 1 } } },
      review: { ...config.review, primaryReviewers: [{ source: "external", id: "existing" }] },
    }));
    await writeFile(path, JSON.stringify(config));
    const warnings = await menu(path, config, ["Save changes"], async () => {
      const latest = JSON.parse(await readFile(path, "utf8"));
      latest.externalAgents.existing.command = availableOnDisk ? process.execPath : missing;
      await writeFile(path, JSON.stringify(latest));
    });
    assert.equal(warnings.length, availableOnDisk ? 0 : 1);
    assert.equal(config.externalAgents!.existing.command, availableOnDisk ? process.execPath : missing);
  });
});

for (const finish of ["Save changes", "Cancel", undefined]) test(`native rename and edit ${finish ?? "Escape"} preserves resource identities and paired schedule/reviewer state`, async () => {
  await workspace(async (path, config) => {
    Object.assign(config, normalizeConfig({ ...config,
      externalAgents: { A: { adapter: "claude-cli", command: process.execPath, model: "custom-model", env: { CUSTOM_OPTION: "manual-shared" }, execution: { model: "custom-role", env: { CUSTOM_OPTION: "manual-execution" } }, review: { env: { CUSTOM_OPTION: "manual-review" } } } },
      execution: { ...config.execution, workerResources: { r: { selection: { source: "external", id: "A" }, maxConcurrent: 1 } }, routes: { execute: [{ resourceId: "r" }], research: [{ resourceId: "r" }] } },
      review: { ...config.review, primaryReviewers: [{ source: "external", id: "A" }], subtaskReviewers: [{ source: "external", id: "A" }] },
      scheduledTasks: { task: { name: "Task", enabled: false, cron: "0 * * * *", kind: "execute", instructions: "A literal", workspace: __dirname, workerResourceId: "r", review: { mode: "selected", reviewers: [{ source: "external", id: "A" }] } } },
    }));
    const original = JSON.stringify(config); await writeFile(path, original);
    const before = structuredClone(config);
    await menu(path, config, ["External workers", "A [claude-cli]", "Identifier:", "Advanced execution overrides", "Timeout (ms):", "Back", "Shared model:", undefined, "Apply edit", "B [claude-cli]", "Identifier:", "Apply edit", "Back", finish], async () => {
      assert.deepEqual(config, before); assert.equal(await readFile(path, "utf8"), original);
    }, ["B", "60000", "__proto__"]);
    if (finish !== "Save changes") assert.equal(await readFile(path, "utf8"), original);
    if (finish === "Cancel") {
      // Explicit Cancel discards every staged change.
      assert.deepEqual(config, before); return;
    }
    // Issue #294: Save persists the cascade; root Escape applies it to the
    // live config only. Both end in the same effective state.
    const saved = finish === "Save changes" ? normalizeConfig(JSON.parse(await readFile(path, "utf8"))) : config;
    if (finish === "Save changes") assert.deepEqual(saved, config);
    assert.equal(saved.externalAgents!.A, undefined); assert.equal(saved.externalAgents!.B, undefined);
    assert.equal(saved.externalAgents!.__proto__.command, "claude"); assert.equal(saved.externalAgents!.__proto__.model, "custom-model");
    assert.equal(saved.externalAgents!.__proto__.execution!.model, "custom-role"); assert.equal(saved.externalAgents!.__proto__.execution!.timeoutMs, 60000);
    assert.deepEqual(saved.externalAgents!.__proto__.env, before.externalAgents!.A.env);
    assert.deepEqual(saved.externalAgents!.__proto__.execution!.env, before.externalAgents!.A.execution!.env);
    assert.deepEqual(saved.externalAgents!.__proto__.review!.env, before.externalAgents!.A.review!.env);
    assert.deepEqual(saved.execution!.routes, before.execution!.routes);
    assert.deepEqual(saved.execution!.workerResources!.r.selection, { source: "external", id: "__proto__" });
    assert.deepEqual(saved.review!.primaryReviewers, [{ source: "external", id: "__proto__" }]);
    assert.deepEqual(saved.review!.subtaskReviewers, [{ source: "external", id: "__proto__" }]);
    assert.equal(saved.scheduledTasks!.task.workerResourceId, "r"); assert.equal(saved.scheduledTasks!.task.enabled, false);
    assert.deepEqual(saved.scheduledTasks!.task.review, { mode: "selected", reviewers: [{ source: "external", id: "__proto__" }] });
    assert.equal(saved.scheduledTasks!.task.instructions, "A literal");
  });
});

for (const adapter of ["run-as-binary", "claude-cli", "codex-cli"] as const)
for (const finish of ["Save changes", "Cancel", undefined]) test(`${adapter} deletion ${finish ?? "Escape"} is one shared transaction`, async () => {
  await workspace(async (path, config) => {
    Object.assign(config, normalizeConfig({ ...config,
      externalAgents: {
        X: { adapter, command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" }, review: { protocol: "pi-reviewer-json-v1" } },
        untouched: { adapter: "codex-cli", command: process.execPath, execution: {}, model: "keep-custom" },
      },
      execution: { ...config.execution, workerResources: { arbitrary: { selection: { source: "external", id: "X" }, maxConcurrent: 1 } }, routes: { execute: [{ resourceId: "arbitrary" }], research: adapter === "run-as-binary" ? [] : [{ resourceId: "arbitrary" }] } },
      review: { ...config.review, primaryReviewers: [{ source: "external", id: "X" }], subtaskReviewers: [{ source: "external", id: "X" }] },
      scheduledTasks: { task: { name: "Task", enabled: true, cron: "0 * * * *", kind: "execute", instructions: "X literal", workspace: __dirname, workerResourceId: "arbitrary", review: { mode: "selected", reviewers: [{ source: "external", id: "X" }] } } },
    }));
    const original = JSON.stringify(config); await writeFile(path, original);
    const before = structuredClone(config);
    const notices: string[] = [];
    await menu(path, config, ["External workers", `X [${adapter}]`, ...(adapter === "run-as-binary" ? [] : ["Identifier:"]), "Delete", "Back", finish], async () => {
      assert.deepEqual(config, before); assert.equal(await readFile(path, "utf8"), original);
      const latest = JSON.parse(original);
      latest.externalAgents.latest = { adapter: "claude-cli", command: process.execPath, review: {}, model: "latest-custom" };
      await writeFile(path, JSON.stringify(latest));
    }, adapter === "run-as-binary" ? [] : ["unapplied-name"], notices);
    const noticeText = notices.join("\n");
    for (const expected of ["Staged deletion of external worker X", "Cancel discards", "Removed worker resource arbitrary", "Removed execute route", "Removed primary layer reviewer X", "Removed subtask layer reviewer X", "removed pin arbitrary", "empty selected-reviewer override reset to inheritance", "Task task disabled", "Later enabling uses configured defaults"]) assert.ok(noticeText.includes(expected), expected);
    if (adapter !== "run-as-binary") assert.ok(noticeText.includes("Removed research route"));
    if (finish !== "Save changes") assert.equal(await readFile(path, "utf8"), original);
    if (finish === "Cancel") {
      // Explicit Cancel discards every staged change.
      assert.deepEqual(config, before); return;
    }
    // Issue #294: Save persists the cascade (merging the concurrent on-disk
    // addition); root Escape applies it to the live config only, without the
    // disk-only "latest" definition.
    const saved = finish === "Save changes" ? normalizeConfig(JSON.parse(await readFile(path, "utf8"))) : config;
    if (finish === "Save changes") assert.deepEqual(saved, config);
    assert.deepEqual(Object.keys(saved.externalAgents!).sort(), finish === "Save changes" ? ["latest", "untouched"] : ["untouched"]);
    assert.deepEqual(saved.externalAgents!.untouched, before.externalAgents!.untouched);
    if (finish === "Save changes") assert.equal(saved.externalAgents!.latest.model, "latest-custom");
    assert.equal(saved.externalAgents!["unapplied-name"], undefined);
    assert.deepEqual(saved.execution!.workerResources, {}); assert.deepEqual(saved.execution!.routes, { execute: [], research: [] });
    assert.deepEqual(saved.review!.primaryReviewers, []); assert.deepEqual(saved.review!.subtaskReviewers, []);
    assert.equal(saved.scheduledTasks!.task.enabled, false); assert.equal(saved.scheduledTasks!.task.workerResourceId, undefined); assert.equal(saved.scheduledTasks!.task.review, undefined);
    assert.equal(saved.scheduledTasks!.task.instructions, "X literal");
  });
});

test("created definition can be edited and renamed before explicit enrollment and shared Save", async () => {
  await workspace(async (path, config) => {
    // Use the owned fixture directory, not the host PATH: no Codex is installed here.
    const fixturePath = join(path, "..");
    creations = [{ ...structuredClone(definitions[0]), command: join(__dirname, "missing", "codex"), env: { PATH: fixturePath } }];
    const warnings = await menu(path, config, ["External workers", "Create worker", "codex [codex-cli]", "Identifier:", "Apply edit", "Back", "Worker resources", "Add worker resource", "back [codex-cli]", "1  current", "Back", "Save changes"], undefined, ["back"]);
    assert.deepEqual(warnings, [
      "Definition back, shared: removed custom executable (1); using automatic native command.",
      "External worker back cannot run until its Codex binary is installed and available.",
    ]);
    assert.equal(config.externalAgents!.back.command, "codex");
    assert.deepEqual(config.externalAgents!.back.env, { PATH: fixturePath });
    assert.deepEqual(Object.keys(config.externalAgents!), ["back"]);
    assert.deepEqual(config.execution!.workerResources!["external-back"].selection, { source: "external", id: "back" });
    assert.deepEqual(normalizeConfig(JSON.parse(await readFile(path, "utf8"))), config);
  });
});

for (const adapter of ["claude-cli", "codex-cli"] as const)
for (const finish of ["Save changes", "Cancel", undefined]) test(`${adapter}: real staged creation, enrollment and deletion respects root ${finish ?? "Escape"}`, async () => {
  await workspace(async (path, config) => {
    Object.assign(config, normalizeConfig({ ...config, externalAgents: {
      untouched: { adapter: "codex-cli", command: process.execPath, execution: {}, model: "keep-custom" },
    } }));
    const original = JSON.stringify(config); await writeFile(path, original);
    const before = structuredClone(config), notices: string[] = [];
    useCreationForm = true;
    try {
      const warnings = await menu(path, config, [
        "External workers", "Create worker", adapter === "claude-cli" ? "Claude Code" : "Codex",
        "Identifier:", "Roles:", "Execution and review", "Create", "Back",
        "Worker resources", "Add worker resource", `new-worker [${adapter}]`, "1  current", "Back",
        "Reviewers", "Primary reviewers", `new-worker [${adapter}] ✗`, "Back",
        "Subtask reviewers", `new-worker [${adapter}] ✗`, "Back", "Back",
        "External workers", `new-worker [${adapter}]`, "Delete new-worker", "Back", finish,
      ], async () => {
        assert.deepEqual(config, before);
        assert.equal(await readFile(path, "utf8"), original);
      }, ["new-worker"], notices);
      assert.deepEqual(warnings, []);
      if (finish !== "Save changes") assert.equal(await readFile(path, "utf8"), original);
      if (finish === "Cancel") {
        // Explicit Cancel discards every staged change.
        assert.deepEqual(config, before);
      } else {
        if (finish === "Save changes") assert.deepEqual(normalizeConfig(JSON.parse(await readFile(path, "utf8"))), config);
        // Save and the session-only Escape apply both materialize their
        // existing scalar defaults. The create/delete transaction leaves no
        // definition or activation behind.
        assert.deepEqual(config.externalAgents, before.externalAgents);
        assert.deepEqual(config.execution!.workerResources, {});
        assert.deepEqual(config.execution!.routes, { execute: [], research: [] });
        assert.deepEqual(config.review!.primaryReviewers, []);
        assert.deepEqual(config.review!.subtaskReviewers, []);
        assert.deepEqual(config.scheduledTasks, {});
      }
      const text = notices.join("\n");
      for (const expected of ["Staged deletion of external worker new-worker", "Removed worker resource external-new-worker", "Removed execute route", "Removed research route", "Removed primary layer reviewer new-worker", "Removed subtask layer reviewer new-worker"]) assert.ok(text.includes(expected), expected);
    } finally { useCreationForm = false; }
  });
});

test("creation-form cancellation stages no definition", async () => {
  await workspace(async (path, config, original) => {
    const activeBefore = structuredClone(config);
    creations = [undefined];
    await menu(path, config, ["External workers", "Create worker", "Back", "Cancel"]);
    assert.deepEqual(config, activeBefore);
    assert.equal(await readFile(path, "utf8"), original);
  });
});

// Review pass 1 regression: reference baselines must come from the session's
// opening snapshot, not the already-cascaded draft — a rename earlier in the
// same transaction must not make a later deletion look like a concurrent
// on-disk reference change.
function overlappingCascadeConfig(config: ReviewGateConfig): void {
  Object.assign(config, normalizeConfig({ ...config,
    externalAgents: {
      A: { adapter: "claude-cli", command: process.execPath, model: "model-a", review: {}, execution: {} },
      Y: { adapter: "codex-cli", command: process.execPath, model: "model-y", review: {}, execution: {} },
    },
    review: { ...config.review, primaryReviewers: [{ source: "external", id: "A" }, { source: "external", id: "Y" }] },
  }));
}

for (const finish of ["Save changes", undefined]) test(`overlapping cascades (rename + delete) ${finish ?? "Escape"} without a false reference conflict`, async () => {
  await workspace(async (path, config) => {
    overlappingCascadeConfig(config);
    const original = JSON.stringify(config); await writeFile(path, original);
    await menu(path, config, [
      "External workers", "A [claude-cli]", "Identifier:", "Apply edit",
      "Y [codex-cli]", "Delete Y", "Back", finish,
    ], undefined, ["B"]);
    if (finish !== "Save changes") {
      assert.equal(config.externalAgents!.A, undefined, "the live cascade renamed A → B");
      assert.equal(config.externalAgents!.Y, undefined, "the live cascade removed Y");
      assert.equal(await readFile(path, "utf8"), original, "Escape must not write the config file");
      // Reopen and Save: the seeded operations keep their opening baselines.
      await menu(path, config, ["Save changes"]);
    }
    const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.equal(saved.externalAgents!.A, undefined);
    assert.equal(saved.externalAgents!.Y, undefined);
    assert.equal(saved.externalAgents!.B.model, "model-a");
    assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, [{ source: "external", id: "B" }]);
  });
});

// Review pass 1 regression: a reviewer selection edit (draft-only) made
// BEFORE the agent deletion must not look like a concurrent on-disk change.
for (const finish of ["Save changes", undefined]) test(`a reviewer selection edit before an agent deletion ${finish ?? "Escape"} without a false conflict`, async () => {
  await workspace(async (path, config) => {
    overlappingCascadeConfig(config);
    const original = JSON.stringify(config); await writeFile(path, original);
    await menu(path, config, [
      "Reviewers", "Primary reviewers", "Y [codex-cli] ✓", "Back", "Back",
      "External workers", "Y [codex-cli]", "Delete Y", "Back", finish,
    ]);
    if (finish !== "Save changes") {
      assert.equal(config.externalAgents!.Y, undefined, "the live cascade removed Y");
      assert.deepEqual(effectiveReviewSettings(config).primaryReviewers, [{ source: "external", id: "A" }]);
      assert.equal(await readFile(path, "utf8"), original, "Escape must not write the config file");
      await menu(path, config, ["Save changes"]);
    }
    const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.equal(saved.externalAgents!.Y, undefined);
    assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, [{ source: "external", id: "A" }]);
  });
});

// Review pass 2 regression: the same overlapping cascades split across
// SEPARATE Escape/reopen invocations — the second invocation's opening
// snapshot is post-cascade, so its baselines must come from the retained
// pre-transaction projections, not the reopened state.
test("rename + delete split across Escape/reopen invocations saves without a false conflict", async () => {
  await workspace(async (path, config) => {
    overlappingCascadeConfig(config);
    const original = JSON.stringify(config); await writeFile(path, original);
    // Invocation 1: rename A → B, root Escape.
    await menu(path, config, [
      "External workers", "A [claude-cli]", "Identifier:", "Apply edit", "Back", undefined,
    ], undefined, ["B"]);
    assert.equal(config.externalAgents!.A, undefined, "the live cascade renamed A → B");
    assert.equal(await readFile(path, "utf8"), original, "Escape must not write the config file");
    // Invocation 2: delete Y, Save.
    await menu(path, config, ["External workers", "Y [codex-cli]", "Delete Y", "Back", "Save changes"]);
    const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.equal(saved.externalAgents!.A, undefined);
    assert.equal(saved.externalAgents!.Y, undefined);
    assert.equal(saved.externalAgents!.B.model, "model-a");
    assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, [{ source: "external", id: "B" }]);
  });
});

test("a reviewer selection edit and a later deletion split across invocations save without a false conflict", async () => {
  await workspace(async (path, config) => {
    overlappingCascadeConfig(config);
    const original = JSON.stringify(config); await writeFile(path, original);
    // Invocation 1: drop Y from the primary selection, root Escape.
    await menu(path, config, ["Reviewers", "Primary reviewers", "Y [codex-cli] ✓", "Back", "Back", undefined]);
    assert.deepEqual(effectiveReviewSettings(config).primaryReviewers, [{ source: "external", id: "A" }], "the live selection dropped Y");
    assert.equal(await readFile(path, "utf8"), original, "Escape must not write the config file");
    // Invocation 2: delete Y, Save.
    await menu(path, config, ["External workers", "Y [codex-cli]", "Delete Y", "Back", "Save changes"]);
    const saved = normalizeConfig(JSON.parse(await readFile(path, "utf8")));
    assert.equal(saved.externalAgents!.Y, undefined);
    assert.deepEqual(effectiveReviewSettings(saved).primaryReviewers, [{ source: "external", id: "A" }]);
  });
});
