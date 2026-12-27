import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activate } from "../src/index";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { transitionTaskState } from "../src/execution/task-state";
import { EXECUTOR_TOOL_CATALOG_ENV, createExecutorToolCatalog } from "../src/execution/tool-catalog";
import { workerMessagesForLaunch } from "../src/execution/worker-message-context";
import type { WorkerMessageChannel } from "../src/execution/worker-message";
import { createState } from "../src/state";
import { boundedScalingConfig, initGitRepo, waitFor } from "./helpers/background-controller-fixtures";

test("a settings change affects later launches but cannot revoke the running worker's parent channel", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-launch-"));
  const config = boundedScalingConfig();
  config.execution!.maxWorkers = 2;
  config.execution!.workerResources!.default!.maxConcurrent = 2;
  const channels: Array<WorkerMessageChannel | undefined> = [];
  const nextTurns: Array<WorkerMessageChannel | undefined> = [];
  const messages: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const controller = new BackgroundExecutionController({
    config, state: createState(), cwd: () => root,
    pi: { sendMessage(event: { content: string }) { messages.push(event.content); } },
    lifecycleRunner: async (_group, task) => {
      channels.push(workerMessagesForLaunch("pi-model"));
      config.execution!.workerMessages = config.execution!.workerMessages === false;
      nextTurns.push(workerMessagesForLaunch("pi-model"));
      for (let turn = 0; turn < 2; turn++) {
        workerMessagesForLaunch("run-as-binary");
        workerMessagesForLaunch("codex-cli")?.unavailable("no dynamic tools");
      }
      await pending;
      transitionTaskState(task, "landed");
    },
  });
  const definition = { title: "logger", instructions: "check logger", acceptanceCriteria: ["checked"] };
  try {
    await initGitRepo(root, {});
    const started = await controller.start([definition]);
    await waitFor(() => channels.length === 1);
    assert.ok(channels[0]);
    assert.ok(nextTurns[0], "turning off cannot revoke a running task's grant");
    await controller.add(started.executionId, [{ ...definition, title: "caller" }]);
    await waitFor(() => channels.length === 2);
    assert.equal(channels[1], undefined);
    assert.equal(nextTurns[1], undefined, "turning on cannot grant a running task a channel");
    channels[0].send("logger interface changed");
    await waitFor(() => messages.some(text => text.includes("logger interface changed")));
    const notices = messages.join("\n");
    assert.equal(notices.match(/SubtasksSend unavailable \(run-as-binary\)/g)?.length, 1);
    assert.equal(notices.match(/SubtasksSend unavailable \(no dynamic tools\)/g)?.length, 1);
    assert.ok(messages.some(text => text.includes(started.tasks[0]!.taskId) && text.includes(started.executionId)));
  } finally {
    const roots = controller.associations().groupRoots ?? [];
    release();
    await controller.shutdown();
    await controller.detach();
    for (const owned of roots) await rm(owned, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor exposes the parent tool only in its launch catalog and never registers steering", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worker-tool-"));
  const previous = { ...process.env };
  t.after(async () => {
    for (const key of ["PI_REVIEW_GATE_CONFIG", "PI_REVIEW_GATE_DISABLED", "PI_REVIEW_GATE_RUNTIME_ROLE", EXECUTOR_TOOL_CATALOG_ENV]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  process.env.PI_REVIEW_GATE_CONFIG = join(dir, "config.json");
  await writeFile(process.env.PI_REVIEW_GATE_CONFIG, JSON.stringify({ enabled: true }));
  process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
  delete process.env.PI_REVIEW_GATE_DISABLED;
  for (const enabled of [true, false]) {
    const definitions = new Map<string, any>();
    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    let active = ["read"];
    const names = enabled ? ["read", "SubtasksSend"] : ["read"];
    process.env[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(createExecutorToolCatalog(names));
    await activate({
      registerTool(tool: any) { definitions.set(tool.name, tool); active.push(tool.name); },
      on(name: string, fn: (...args: any[]) => unknown) { hooks.set(name, [...hooks.get(name) ?? [], fn]); },
      getAllTools: () => [{ name: "read", description: "Read" }, ...definitions.values()],
      getActiveTools: () => [...active],
      setActiveTools(names: string[]) { active = [...names]; }, notify() {},
    });
    for (const hook of hooks.get("session_start") ?? []) await hook({ cwd: dir }, { cwd: dir, ui: {}, sessionManager: {} });
    assert.equal(definitions.has("SubtasksSteer"), false);
    assert.equal(definitions.has("SubtasksSend"), enabled);
    assert.equal(active.includes("SubtasksSend"), enabled);
    if (enabled) {
      const result = await definitions.get("SubtasksSend").execute("id", { message: "logger changed" });
      assert.deepEqual(result.details, { message: "logger changed" });
    }
  }
});
