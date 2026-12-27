import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executorEntryId, normalizeConfig, resolvedWorkerRoute, type ReviewGateConfig } from "../src/config";
import { registerReviewSettings } from "../src/settings/command";
import { scopedModelChoices } from "../src/settings/models";
import { YOLO_CONFIRM_MESSAGE, YOLO_ENABLE_WARNING } from "../src/settings/web";

test("/review-settings stages executor and reviewer changes and saves them together", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    customFutureKey: { keep: true },
    externalAgents: {
      "one": {
        adapter: "generic-cli", command: process.execPath, args: [], review: {}
      },
      "two": {
        adapter: "generic-cli", command: process.execPath, args: [], review: {}
      },
      "fake": {
        adapter: "run-as-binary", command: process.execPath, args: [], execution: { protocol: "pi-review-executor-jsonl-v1" }
      }
    },
    review: { activeReviewers: [{ source: "external", id: "one" }] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const selections = [
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "fake [run-as-binary]",
    "1  current",
    "Back",
    rootSettingsRow("Reviewers", "primary 1/2 selected · auto · subtask 1/2 selected · auto"),
    reviewSettingsRow("Primary reviewers", "1/2 selected"),
    "two [generic-cli] ✗",
    "Back",
    "Back",
    rootSettingsRow("Global concurrency", "4"),
    "2",
    "Save changes",
  ];

  await registered.handler("", contextWithSelections(selections));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    "external-fake": {
      selection: { source: "external", id: "fake" },
      maxConcurrent: 1,
    },
  });
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId: "external-fake" }],
    research: [],
  });
  assert.equal(saved.execution.activeExecutor, undefined);
  assert.equal(saved.execution.maxWorkers, 2);
  // The manual primary edit persists in the split form; the subtask set keeps
  // the imported legacy selections, and the legacy key is gone.
  assert.deepEqual(saved.review.primaryReviewers, [
    { source: "external", id: "one" },
    { source: "external", id: "two" },
  ]);
  assert.deepEqual(saved.review.subtaskReviewers, [{ source: "external", id: "one" }]);
  assert.equal(saved.review.primaryEnabled, true);
  assert.equal(saved.review.subtaskEnabled, true);
  assert.equal(saved.review.reviewLandedChanges, false);
  assert.equal(saved.review.activeReviewers, undefined);
  // The canonical catalog keeps the configured agent order; settings saves
  // never reorder or migrate the shared external agent list.
  assert.deepEqual(Object.keys(saved.externalAgents), ["one", "two", "fake"]);
  assert.equal(saved.reviewers, undefined);
  assert.equal(saved.enabledReviewerIds, undefined);
  assert.deepEqual(saved.customFutureKey, { keep: true });
  assert.deepEqual(config.execution?.workerResources, {
    "external-fake": {
      selection: { source: "external", id: "fake" },
      maxConcurrent: 1,
    },
  });
});

test("/review-settings builds a keyed executor catalog with per-model concurrency", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-pool-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      qwen: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" } },
      deepseek: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" } },
    },
    execution: {
workerResources: {},
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "qwen [run-as-binary]",
    "1  current",
    "Add worker resource",
    "deepseek [run-as-binary]",
    "3",
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // The catalog is keyed and unordered: saves persist insertion order, and
  // role priorities live in the explicit routes. Each explicit Add inserts its
  // new entry at slot 1 (#370), so the later add leads the route.
  assert.deepEqual(saved.execution.workerResources, {
    "external-qwen": { selection: { source: "external", id: "qwen" }, maxConcurrent: 1 },
    "external-deepseek": { selection: { source: "external", id: "deepseek" }, maxConcurrent: 3 },
  });
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId: "external-deepseek" }, { resourceId: "external-qwen" }],
    research: [],
  });
  assert.equal(saved.execution.activeExecutor, undefined);
});

test("/review-settings independently excludes a shared worker resource from research", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-routes-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      qwen: { adapter: "codex-cli", command: process.execPath, execution: {} },
      deepseek: { adapter: "codex-cli", command: process.execPath, execution: {} },
    },
    execution: {
workerResources: {
  "qwen": {
    selection: { source: "external", id: "qwen" }, maxConcurrent: 1
  },
  "deepseek": {
    selection: { source: "external", id: "deepseek" }, maxConcurrent: 2
  }
},
      routes: {
        execute: [{ resourceId: "qwen" }, { resourceId: "deepseek" }],
        research: [{ resourceId: "qwen" }, { resourceId: "deepseek" }]
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Research priority", "qwen → deepseek"),
    "2. deepseek [codex-cli] · Configured by agent · shared max 2",
    "Exclude from this route",
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId: "qwen" }, { resourceId: "deepseek" }]);
  assert.deepEqual(saved.execution.routes.research, [{ resourceId: "qwen" }]);
  assert.equal(saved.execution.workerResources.deepseek.maxConcurrent, 2);
});

test("worker resource rows sort by displayed label, not saved key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-label-sort-"));
  const configPath = join(dir, "review-gate.json");
  // Saved keys sort a-key < b-key, but the displayed labels sort alpha < zeta,
  // so label ordering must win over key ordering (case-insensitively).
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      "alpha": { adapter: "codex-cli", command: process.execPath, execution: {} },
      "zeta": { adapter: "codex-cli", command: process.execPath, execution: {} }
    },
    execution: {
      workerResources: {
        "a-key": { selection: { source: "external", id: "zeta" }, maxConcurrent: 1 },
        "b-key": { selection: { source: "external", id: "alpha" }, maxConcurrent: 2 }
      }
    }
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  // Selecting row 1 by its label only passes when alpha (key b-key) is listed
  // first; a key-based sort would put zeta (key a-key) on row 1.
  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "2 models · 3 slots"),
    "1. alpha [codex-cli] · shared max 2",
    "Back",
    undefined,
  ]));
});

test("/review-settings clear-all saves a valid review-disabled configuration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-empty-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Reviewers", "primary 1/1 selected · auto · subtask 1/1 selected · auto"),
    reviewSettingsRow("Primary reviewers", "1/1 selected"),
    "Clear all",
    "Back",
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.review.primaryReviewers, []);
  // The untouched subtask set keeps the imported legacy selection.
  assert.deepEqual(saved.review.subtaskReviewers, [{ source: "external", id: "one" }]);
  assert.equal(saved.review.activeReviewers, undefined);
});

test("root Escape leaves the settings file unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-cancel-"));
  const configPath = join(dir, "review-gate.json");
  const original = JSON.stringify({
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  });
  await writeFile(configPath, original, "utf8");
  const config: ReviewGateConfig = normalizeConfig(JSON.parse(original));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Retention", "On failure"),
    retentionSubmenuRow("Bundle retention", "On failure"),
    "Always",
    undefined,
  ]));

  assert.equal(await readFile(configPath, "utf8"), original);
});

test("internal executor uses the exact Pi model label and canonical value", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-model-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    // This test exercises model selection and persistence, not executable discovery.
    // Keep the master gate disabled so it does not require a full Pi CLI on PATH.
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-sol [openai-codex]",
    "1  current",
    "Back",
    "Save changes",
  ], [{ model: reasoningModel("openai-codex", "gpt-5.6-sol") }]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtc29s": {
      selection: {
        source: "pi",
        model: "openai-codex/gpt-5.6-sol",
      },
      maxConcurrent: 1,
    },
  });
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtc29s", thinkingLevel: "high" }],
    research: [{ resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtc29s", thinkingLevel: "high" }],
  });
});

test("first settings save persists the normalized shared external catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-catalog-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
enabled: true,
externalAgents: {
  "legacy": {
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: {
      args: ["legacy-reviewer.cjs"],
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "legacy" }
    ] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections(["Save changes"]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // Save without any manual edit persists the effective split fields (the
  // legacy import copied into both sets) and removes the legacy key.
  assert.deepEqual(saved.review.primaryReviewers, [{ source: "external", id: "legacy" }]);
  assert.deepEqual(saved.review.subtaskReviewers, [{ source: "external", id: "legacy" }]);
  assert.equal(saved.review.activeReviewers, undefined);
  // The canonical config is persisted as configured; review defaults are
  // applied at resolution time, never rewritten into the stored record.
  assert.deepEqual(saved.externalAgents, {
    legacy: {
      adapter: "generic-cli",
      command: process.execPath,
      args: [],
      review: {
        args: ["legacy-reviewer.cjs"],
      },
    },
  });
});

test("reviewer picker includes scoped models and shared review-capable external agents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-review-models-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      "codex": {
        adapter: "codex-cli",
        command: "codex",
        review: { timeoutMs: 300000 },
        execution: { timeoutMs: 1800000 }
      }
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Reviewers", "primary 0/2 selected · auto off (no reviewers) · subtask 0/2 selected · auto off (no reviewers) — review disabled by master setting"),
    reviewSettingsRow("Primary reviewers", "0/2 selected"),
    "gpt-5.6-sol [openai-codex] ✗",
    "High  current",
    "codex [codex-cli] ✗",
    "Back",
    "Back",
    "Save changes",
  ], [{ model: reasoningModel("openai-codex", "gpt-5.6-sol") }]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.review.primaryReviewers, [
    { source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "high" },
    { source: "external", id: "codex" },
  ]);
  // The unedited subtask set keeps the (empty) imported legacy selection.
  assert.deepEqual(saved.review.subtaskReviewers, []);
  assert.equal(saved.review.activeReviewers, undefined);
});

test("review policy values are staged and saved atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-policy-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    maxCorrectionCycles: 1,
    implementationGuidanceAfterCorrectionAttempts: 1,
    review: { activeReviewers: [] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Review policy", "1 corrections · concrete after 1"),
    "Automatic correction attempts  1",
    "Concrete guidance after        1",
    "Back",
    "Save changes",
  ], [], ["4", "2"]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.maxCorrectionCycles, 4);
  assert.equal(saved.implementationGuidanceAfterCorrectionAttempts, 2);
});

test("reviewer and executor timeouts are staged and saved together", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-timeouts-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    reviewerTimeoutMs: 600000,
    executorTimeoutMs: 1800000,
    review: { activeReviewers: [] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Timeouts", "review 10m · executor 30m"),
    "Reviewer timeout  10m",
    "Executor timeout  30m",
    "Back",
    "Save changes",
  ], [], ["20", "90"]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.reviewerTimeoutMs, 1_200_000);
  assert.equal(saved.executorTimeoutMs, 5_400_000);
  assert.equal(config.reviewerTimeoutMs, 1_200_000);
  assert.equal(config.executorTimeoutMs, 5_400_000);
});

test("bundle retention is staged and saved from review settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-retention-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    retainBundles: "on-failure",
    review: { activeReviewers: [] },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Retention", "On failure"),
    retentionSubmenuRow("Bundle retention", "On failure"),
    "Always",
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.retainBundles, "always");
  assert.equal(config.retainBundles, "always");
});

test("spawned Pi session deletion is Off by default, staged on save, and untouched on cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-session-cleanup-"));
  const configPath = join(dir, "review-gate.json");
  const original = JSON.stringify({
    enabled: true,
    retainBundles: "on-failure",
    review: { activeReviewers: [] },
  });
  await writeFile(configPath, original, "utf8");
  const config: ReviewGateConfig = normalizeConfig(JSON.parse(original));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  // The Retention submenu opens on the default and cancelling writes nothing.
  await registered.handler("", contextWithSelections([
    rootSettingsRow("Retention", "On failure"),
    "Back",
    undefined,
  ]));
  assert.equal(await readFile(configPath, "utf8"), original, "cancel must not write the settings file");

  // The opt-in is explicit: toggling it On and saving persists the change.
  const savedConfig: ReviewGateConfig = normalizeConfig(JSON.parse(original));
  const savedHarness = commandHarness();
  registerReviewSettings({ pi: savedHarness.pi, config: savedConfig, configPath });
  await savedHarness.handler("", contextWithSelections([
    rootSettingsRow("Retention", "On failure"),
    retentionSubmenuRow("Spawned Pi sessions", "Retained"),
    "Back",
    "Save changes",
  ]));
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).deleteSpawnedPiSessionsOnCleanup, true);
  assert.equal(savedConfig.deleteSpawnedPiSessionsOnCleanup, true);
});

test("subtasks view is staged and saved as a global review setting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-subtasks-view-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    ui: { subtasksViewExpanded: false },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "hidden"),
    subtasksSubmenuRow("Subtasks view", "Collapsed"),
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.ui.subtasksViewExpanded, true);
  assert.equal(config.ui?.subtasksViewExpanded, true);
});

test("subtask task IDs default off and are staged and saved as a global review setting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-subtask-task-ids-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    ui: { subtasksViewExpanded: false },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  // The shipped default is off: no ui key means the prefix stays hidden.
  assert.equal(config.ui?.showSubtaskTaskIds, undefined);
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "hidden"),
    subtasksSubmenuRow("Subtask task IDs", "Hidden"),
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.ui.showSubtaskTaskIds, true);
  assert.equal(config.ui?.showSubtaskTaskIds, true, "the live config carries the saved choice");
  // Only the owned preference changed; the sibling view preference is intact.
  assert.equal(saved.ui.subtasksViewExpanded, false);

  // Reopening shows the saved choice, and toggling it back off persists off.
  const reopened = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const secondHarness = commandHarness();
  registerReviewSettings({ pi: secondHarness.pi, config: reopened, configPath });
  await secondHarness.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "shown"),
    subtasksSubmenuRow("Subtask task IDs", "Shown"),
    "Back",
    "Save changes",
  ]));

  const savedOff = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(savedOff.ui.showSubtaskTaskIds, false);
  assert.equal(reopened.ui?.showSubtaskTaskIds, false);

  // Session-only apply (root Escape) installs the choice live and writes nothing.
  const beforeEscape = await readFile(configPath, "utf8");
  const sessionConfig = normalizeConfig(JSON.parse(beforeEscape));
  const sessionHarness = commandHarness();
  registerReviewSettings({ pi: sessionHarness.pi, config: sessionConfig, configPath });
  await sessionHarness.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "hidden"),
    subtasksSubmenuRow("Subtask task IDs", "Hidden"),
    "Back",
    undefined,
  ]));

  assert.equal(sessionConfig.ui?.showSubtaskTaskIds, true, "Escape applies the staged choice to the live config");
  assert.equal(await readFile(configPath, "utf8"), beforeEscape, "Escape never writes the settings file");
});

test("subtask notification mode is staged and saved with quiet as the default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-subtask-notifications-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "hidden"),
    subtasksSubmenuRow("Subtask notifications", "Quiet"),
    "Noisy — include running and reviewing",
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.execution.subtaskNotifications, "noisy");
  assert.equal(config.execution?.subtaskNotifications, "noisy");
});

test("#673 subtask model selection defaults off and is staged, saved, and applied for the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-subtask-models-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: true, review: { activeReviewers: [] }, execution: {} }), "utf8");
  const load = async () => normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const toggle = async (config: Awaited<ReturnType<typeof load>>, from: "On" | "Off", finish: string | undefined) => {
    const registered = commandHarness();
    registerReviewSettings({ pi: registered.pi, config, configPath });
    await registered.handler("", contextWithSelections([
      rootSubtasksRow("Quiet", "Collapsed", "hidden", from),
      subtasksSubmenuRow("Subtask model selection", from),
      "Back",
      finish,
    ]));
  };

  const config = await load();
  assert.equal(config.execution?.subtaskModelSelection, undefined, "no stored key means off");
  await toggle(config, "Off", "Save changes");
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).execution.subtaskModelSelection, true);
  assert.equal(config.execution?.subtaskModelSelection, true, "the live config carries the saved choice");

  const session = await load();
  const before = await readFile(configPath, "utf8");
  await toggle(session, "On", undefined);
  assert.equal(session.execution?.subtaskModelSelection, false, "Escape applies the staged choice to the session");
  assert.equal(await readFile(configPath, "utf8"), before, "Escape never writes the settings file");
  assert.throws(() => normalizeConfig({ execution: { subtaskModelSelection: "yes" } }), /execution\.subtaskModelSelection must be a boolean/);
});

test("#1312 worker messages default on and are staged, persisted, and applied for the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-worker-messages-"));
  const configPath = join(dir, "review-gate.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, review: { activeReviewers: [] }, execution: {} }), "utf8");
    const load = async () => normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
    const toggle = async (config: Awaited<ReturnType<typeof load>>, from: "On" | "Off", finish: string | undefined) => {
      const registered = commandHarness();
      registerReviewSettings({ pi: registered.pi, config, configPath });
      await registered.handler("", contextWithSelections([
        rootSubtasksRow("Quiet", "Collapsed", "hidden", "Off", from),
        subtasksSubmenuRow("Worker messages", from),
        "Back",
        finish,
      ]));
    };

    const config = await load();
    assert.equal(config.execution?.workerMessages, true, "no stored key means on");
    await toggle(config, "On", "Save changes");
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).execution.workerMessages, false);
    assert.equal(config.execution?.workerMessages, false, "the live config carries the saved choice");

    const session = await load();
    const beforeEscape = await readFile(configPath, "utf8");
    await toggle(session, "Off", undefined);
    assert.equal(session.execution?.workerMessages, true, "Escape applies the staged choice to the session");
    assert.equal(await readFile(configPath, "utf8"), beforeEscape, "Escape never writes the settings file");

    const savedOn = await load();
    await toggle(savedOn, "Off", "Save changes");
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).execution.workerMessages, true);
    assert.equal(savedOn.execution?.workerMessages, true);
    assert.throws(() => normalizeConfig({ execution: { workerMessages: "yes" } }), /execution\.workerMessages must be a boolean/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the subtask controls group under one root Subtasks row with Save, session Escape, and Cancel unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-subtasks-group-"));
  const configPath = join(dir, "review-gate.json");
  const original = JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
    ui: { subtasksViewExpanded: false },
  });
  await writeFile(configPath, original, "utf8");

  // Grouping: one root row replaces the subtask controls, every other row
  // keeps its order, and the submenu exposes the same controls plus Back.
  const menus: Array<{ title: string; options: string[] }> = [];
  let rootVisits = 0;
  const grouped = normalizeConfig(JSON.parse(original));
  const groupedHarness = commandHarness();
  registerReviewSettings({ pi: groupedHarness.pi, config: grouped, configPath });
  await groupedHarness.handler("", {
    scopedModels: [],
    ui: {
      async select(title: string, options: string[]): Promise<string | undefined> {
        menus.push({ title, options });
        if (title === "Review settings") return rootVisits++ === 0 ? rootSubtasksRow("Quiet", "Collapsed", "hidden") : "Cancel";
        if (title === "Subtasks") return "Back";
        return undefined;
      },
      notify() {},
    },
  });
  const root = menus.find((menu) => menu.title === "Review settings")!.options;
  assert.deepEqual(
    root.slice(0, ROOT_SETTING_LABELS.length).map((row) => row.split(/\s{2,}/)[0]),
    [...ROOT_SETTING_LABELS],
    "one Subtasks row sits at the first replaced row and every other root row keeps its order",
  );
  assert.ok(
    !root.some((row) =>
      row.startsWith("Subtask notifications") || row.startsWith("Subtasks view") || row.startsWith("Subtask task IDs")),
    "no replaced subtask row survives at the root",
  );
  const submenu = menus.find((menu) => menu.title === "Subtasks")!;
  assert.deepEqual(
    submenu.options.map((row) => row.split(/\s{2,}/)[0]),
    ["Subtask notifications", "Subtasks view", "Subtask task IDs", "Subtask model selection", "Worker messages", "Back"],
    "the submenu exposes every grouped control, then Back",
  );
  assertAlignedValueColumn(submenu.options.slice(0, SUBTASKS_SUBMENU_LABELS.length), SUBTASKS_SUBMENU_LABELS);
  assert.equal(await readFile(configPath, "utf8"), original, "Back then Cancel writes nothing");

  // One submenu visit stages all three, and the root's Save persists them.
  const savedConfig = normalizeConfig(JSON.parse(original));
  const savedHarness = commandHarness();
  registerReviewSettings({ pi: savedHarness.pi, config: savedConfig, configPath });
  await savedHarness.handler("", contextWithSelections([
    rootSubtasksRow("Quiet", "Collapsed", "hidden"),
    subtasksSubmenuRow("Subtask notifications", "Quiet"),
    "Noisy — include running and reviewing",
    // The re-shown submenu row carries the staged value, and leaving the
    // picker on Escape keeps it.
    subtasksSubmenuRow("Subtask notifications", "Noisy"),
    undefined,
    subtasksSubmenuRow("Subtasks view", "Collapsed"),
    subtasksSubmenuRow("Subtask task IDs", "Hidden"),
    "Back",
    "Save changes",
  ]));
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.execution.subtaskNotifications, "noisy");
  assert.equal(saved.ui.subtasksViewExpanded, true);
  assert.equal(saved.ui.showSubtaskTaskIds, true);
  assert.equal(savedConfig.execution?.subtaskNotifications, "noisy", "the live config carries the saved choice");

  // Root Escape applies the staged submenu change to the session and writes
  // nothing; the reopened root row shows the saved values.
  const beforeEscape = await readFile(configPath, "utf8");
  const sessionConfig = normalizeConfig(JSON.parse(beforeEscape));
  const sessionHarness = commandHarness();
  registerReviewSettings({ pi: sessionHarness.pi, config: sessionConfig, configPath });
  await sessionHarness.handler("", contextWithSelections([
    rootSubtasksRow("Noisy", "Expanded", "shown"),
    subtasksSubmenuRow("Subtasks view", "Expanded"),
    "Back",
    undefined,
  ]));
  assert.equal(sessionConfig.ui?.subtasksViewExpanded, false, "Escape applies the staged choice to the live config");
  assert.equal(await readFile(configPath, "utf8"), beforeEscape, "Escape never writes the settings file");

  // Cancel discards the staged submenu change, live config and disk alike.
  const cancelled = normalizeConfig(JSON.parse(beforeEscape));
  const cancelHarness = commandHarness();
  registerReviewSettings({ pi: cancelHarness.pi, config: cancelled, configPath });
  await cancelHarness.handler("", contextWithSelections([
    rootSubtasksRow("Noisy", "Expanded", "shown"),
    subtasksSubmenuRow("Subtask task IDs", "Shown"),
    "Back",
    "Cancel",
  ]));
  assert.equal(cancelled.ui?.showSubtaskTaskIds, true, "Cancel leaves the live config unchanged");
  assert.equal(await readFile(configPath, "utf8"), beforeEscape, "Cancel never writes the settings file");
});

test("deferred Pi tools toggle is staged, persisted, and labeled for local/new-subtask application", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-deferred-tools-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  let appliedImmediately: boolean | undefined;
  registerReviewSettings({
    pi: registered.pi,
    config,
    configPath,
    onSaved: (saved) => { appliedImmediately = saved.execution?.deferredPiTools; },
  });

  await registered.handler("", contextWithSelections([
    rootToolsRow("On", "50 MiB max download · headless browser"),
    toolsSettingsRow("Deferred Pi tools", "On · local now, new subtasks"),
    "Back",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.execution.deferredPiTools, false);
  assert.equal(config.execution?.deferredPiTools, false);
  assert.equal(appliedImmediately, false);
});

test("browser idle expiry validates, stages, cancels and reloads through Web settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-idle-"));
  const configPath = join(dir, "review-gate.json");
  const original = JSON.stringify({ enabled: false, review: { activeReviewers: [] }, web: { future: true } });
  await writeFile(configPath, original);
  const config = normalizeConfig(JSON.parse(original));
  const registered = commandHarness();
  const reloaded: number[] = [];
  registerReviewSettings({ pi: registered.pi, config, configPath, onSaved: (next) => { reloaded.push(next.web!.browserIdleExpiryMinutes); } });
  const webRow = rootToolsRow("On", "50 MiB max download · headless browser");
  const toolsWebRow = toolsSettingsRow("Web", "50 MiB max download · headless browser");
  const idleRow = webSettingsRow("Browser idle expiry", "15 minutes");
  await registered.handler("", contextWithSelections([webRow, toolsWebRow, idleRow, "Back", "Back", "Cancel"], [], ["30"]));
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.equal(config.web!.browserIdleExpiryMinutes, 15);
  assert.deepEqual(reloaded, []);

  const invalid = ["-1", "1.5", "NaN", "Infinity", "9007199254740992", "", "abc"];
  const errors: string[] = [];
  const ctx = contextWithSelections([
    webRow, toolsWebRow, ...invalid.map(() => idleRow), idleRow, idleRow,
    webSettingsRow("Browser idle expiry", "30 minutes"), "Back", "Back", "Save changes",
  ], [], [...invalid, undefined, "30", undefined]) as { ui: { notify: (message: string, type?: string) => void } };
  ctx.ui.notify = (message, type) => { if (type === "error") errors.push(message); };
  await registered.handler("", ctx);
  assert.equal(errors.length, invalid.length);
  assert.ok(errors.every((message) => message.includes("Enter 0 to disable idle close")));
  assert.equal(config.web!.browserIdleExpiryMinutes, 30);
  assert.deepEqual(reloaded, [30]);
  let saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserIdleExpiryMinutes, 30);
  assert.equal(saved.web.future, true);
  assert.equal(saved.web.browserInteractionApproval, "ask");
  assert.equal(saved.web.fetch.maxDownloadBytes, 50 * 1024 * 1024);

  // Entering 0 stages the disabled display and persists it on save.
  const zeroRow = webSettingsRow("Browser idle expiry", "0 · idle close disabled");
  await registered.handler("", contextWithSelections([webRow, toolsWebRow, webSettingsRow("Browser idle expiry", "30 minutes"), zeroRow, "Back", "Back", "Save changes"], [], ["0"]));
  assert.equal(config.web!.browserIdleExpiryMinutes, 0);
  assert.deepEqual(reloaded, [30, 0]);
  saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserIdleExpiryMinutes, 0);
  assert.equal(saved.web.future, true);
});

test("download retention validates, stages, cancels and reloads through Web settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-retention-"));
  const configPath = join(dir, "review-gate.json");
  const original = JSON.stringify({ enabled: false, review: { activeReviewers: [] }, web: { future: true } });
  await writeFile(configPath, original);
  const config = normalizeConfig(JSON.parse(original));
  const registered = commandHarness();
  const reloaded: number[] = [];
  registerReviewSettings({ pi: registered.pi, config, configPath, onSaved: (next) => { reloaded.push(next.web!.browserDownloadRetention); } });
  const webRow = rootToolsRow("On", "50 MiB max download · headless browser");
  const toolsWebRow = toolsSettingsRow("Web", "50 MiB max download · headless browser");
  const retentionRow = webSettingsRow("Download retention", "8 unsaved per session");

  // Cancel: staging a value and backing out never persists it.
  await registered.handler("", contextWithSelections([webRow, toolsWebRow, retentionRow, "Back", "Back", "Cancel"], [], ["3"]));
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.equal(config.web!.browserDownloadRetention, 8);
  assert.deepEqual(reloaded, []);

  // Invalid input is rejected with a precise error and never staged.
  const invalid = ["-1", "1.5", "NaN", "Infinity", "9007199254740992", "", "abc"];
  const errors: string[] = [];
  const ctx = contextWithSelections([
    webRow, toolsWebRow, ...invalid.map(() => retentionRow), retentionRow, retentionRow,
    webSettingsRow("Download retention", "3 unsaved per session"), "Back", "Back", "Save changes",
  ], [], [...invalid, undefined, "3", undefined]) as { ui: { notify: (message: string, type?: string) => void } };
  ctx.ui.notify = (message, type) => { if (type === "error") errors.push(message); };
  await registered.handler("", ctx);
  assert.equal(errors.length, invalid.length);
  assert.ok(errors.every((message) => message.includes("Enter 0 for unlimited")));
  assert.equal(config.web!.browserDownloadRetention, 3);
  assert.deepEqual(reloaded, [3]);
  let saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserDownloadRetention, 3);
  assert.equal(saved.web.future, true);

  // Entering 0 stages the unlimited display and persists it on save.
  const zeroRow = webSettingsRow("Download retention", "0 · unlimited unsaved downloads");
  await registered.handler("", contextWithSelections([webRow, toolsWebRow, webSettingsRow("Download retention", "3 unsaved per session"), zeroRow, "Back", "Back", "Save changes"], [], ["0"]));
  assert.equal(config.web!.browserDownloadRetention, 0);
  assert.deepEqual(reloaded, [3, 0]);
  saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserDownloadRetention, 0);
});

test("web settings stage and save the maximum download size in MiB", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-web-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    web: { search: { maxResults: 7 } },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Maximum download", "50 MiB"),
    "Back",
    "Back",
    "Save changes",
  ], [], ["96"]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.fetch.maxDownloadBytes, 96 * 1024 * 1024);
  assert.equal(saved.web.search.maxResults, 7);
  assert.equal(config.web?.fetch.maxDownloadBytes, 96 * 1024 * 1024);
});

test("internal executor and reviewers persist independent per-model reasoning levels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    // This test exercises settings serialization, not executable discovery.
    // Keep the master gate disabled so it is portable to hosts where the
    // pi launcher is not installed on PATH.
    enabled: false,
    execution: {
      workerResources: {
        "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ": { selection: { source: "pi", model: "openai-codex/gpt-5.6-luna" }, maxConcurrent: 4 },
      },
      routes: {
        execute: [{ resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ", thinkingLevel: "high" }],
        research: [{ resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ" }],
      },
    },
    review: {
      activeReviewers: [
        { source: "pi", model: "openai-codex/gpt-5.6-luna" },
        { source: "pi", model: "openai-codex/gpt-5.6-sol" },
      ],
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Execution priority", "gpt-5.6-luna"),
    "1. gpt-5.6-luna [openai-codex] · High · shared max 4",
    "Thinking  High",
    "Max",
    "Back",
    "Back",
    rootSettingsRow("Reviewers", "primary 2/2 selected · auto · subtask 2/2 selected · auto — review disabled by master setting"),
    reviewSettingsRow("Primary reviewers", "2/2 selected"),
    "Reasoning · gpt-5.6-luna [openai-codex]  High",
    "Max",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ": {
      selection: {
        source: "pi",
        model: "openai-codex/gpt-5.6-luna",
      },
      maxConcurrent: 4,
    },
  });
  assert.deepEqual(saved.execution.routes, {
    execute: [{
      resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ",
      thinkingLevel: "max",
    }],
    research: [{
      resourceId: "pi-b3BlbmFpLWNvZGV4L2dwdC01LjYtbHVuYQ",
    }],
  });
  assert.deepEqual(saved.review.primaryReviewers, [
    { source: "pi", model: "openai-codex/gpt-5.6-luna", thinkingLevel: "max" },
    { source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "high" },
  ]);
  // The unedited subtask set keeps the imported legacy selections with their
  // own materialized reasoning levels.
  assert.deepEqual(saved.review.subtaskReviewers, [
    { source: "pi", model: "openai-codex/gpt-5.6-luna", thinkingLevel: "high" },
    { source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "high" },
  ]);
  assert.equal(saved.review.activeReviewers, undefined);
});

test("scoped model reasoning choices omit unsupported extended levels", () => {
  const [local] = scopedModelChoices({
    scopedModels: [{ model: { provider: "llamacpp", id: "local", reasoning: true } }],
  })!;
  assert.deepEqual(local.supportedThinkingLevels, ["off", "minimal", "low", "medium", "high"]);
});

test("executor concurrency is staged and saved atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-workers-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Global concurrency", "4"),
    "12",
    "Save changes",
  ]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.execution.maxWorkers, 12);
  assert.equal(config.execution?.maxWorkers, 12);
});

test("retry policy is staged and saved atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-parallel-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Retry policy", "2 retries · 1s base"),
    retrySettingsRow("Retries after initial attempt", "2"),
    "Back",
    "Save changes",
  ], [], ["5"]));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.execution.retryPolicy.maxRetries, 5);
  assert.equal(config.execution?.retryPolicy?.maxRetries, 5);
});

test("Web approval choices stage, cancel, persist, and immediately notify the local sync hook", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-approval-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: true, review: { activeReviewers: [] } }));
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  const savedPolicies: string[] = [];
  registerReviewSettings({ pi: registered.pi, config, configPath, onSaved: (next) => { savedPolicies.push(next.web!.browserInteractionApproval); } });
  let currentLabel = "Ask";
  for (const [label, policy] of [["Automatically Accept", "automatically-accept"], ["Automatically Deny", "automatically-deny"], ["Ask", "ask"]]) {
    const choices = [
      ...webToolsRows("50 MiB max download · headless browser"),
      webSettingsRow("Browser interaction approval", currentLabel),
      label, "Back", "Back",
    ];
    const before = await readFile(configPath, "utf8");
    await registered.handler("", contextWithSelections([...choices, "Cancel"]));
    assert.equal(await readFile(configPath, "utf8"), before);
    await registered.handler("", contextWithSelections([...choices, "Save changes"]));
    assert.equal(config.web!.browserInteractionApproval, policy);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).web.browserInteractionApproval, policy);
    assert.equal(savedPolicies.at(-1), policy);
    currentLabel = label;
  }
  assert.deepEqual(savedPolicies, ["automatically-accept", "automatically-deny", "ask"]);
});

test("browser visibility stages, cancels, persists, and applies immediately through the local sync hook", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-visibility-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: true, review: { activeReviewers: [] } }));
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  const savedValues: boolean[] = [];
  registerReviewSettings({ pi: registered.pi, config, configPath, onSaved: (next) => { savedValues.push(next.web!.browserVisible); } });
  const headlessToolsRows = webToolsRows("50 MiB max download · headless browser");
  const visibilityRow = webSettingsRow("Browser visibility", "Headless · no window (default)");

  // Stage headed, then Cancel: nothing persists, nothing relaunches.
  const before = await readFile(configPath, "utf8");
  await registered.handler("", contextWithSelections([
    ...headlessToolsRows, visibilityRow, "Headed · visible browser window", "Back", "Back", "Cancel",
  ]));
  assert.equal(await readFile(configPath, "utf8"), before);
  assert.equal(config.web!.browserVisible, false);
  assert.deepEqual(savedValues, []);

  // Stage headed again and save: persisted and delivered to onSaved, where
  // the live-browser application happens.
  await registered.handler("", contextWithSelections([
    ...headlessToolsRows, visibilityRow, "Headed · visible browser window", "Back", "Back", "Save changes",
  ]));
  assert.equal(config.web!.browserVisible, true);
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserVisible, true);
  assert.deepEqual(savedValues, [true]);

  // Saving again from the headed summary back to headless persists the
  // reverse value through the same staged menu.
  const headedRow = webSettingsRow("Browser visibility", "Headed · visible browser window");
  const headedContext = contextWithSelections([
    ...webToolsRows("50 MiB max download · headed browser"),
    headedRow, "Headless · no window (default)", "Back", "Back", "Save changes",
  ]);
  await registered.handler("", headedContext);
  assert.equal(config.web!.browserVisible, false);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")).web.browserVisible, false);
  assert.deepEqual(savedValues, [true, false]);
});

test("browser permissions submenu stages independent toggles and saves or cancels them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-browser-permissions-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: false, review: { activeReviewers: [] } }));
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  // Stage two toggles and cancel: nothing is persisted.
  const before = await readFile(configPath, "utf8");
  await registered.handler("", contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "0 of 11 enabled"),
    browserPermissionsRow("Model uploads", "Off"),
    browserPermissionsRow("Local networks (human and model)", "Off"),
    "Back",
    "Back",
    "Back",
    "Cancel",
  ]));
  assert.equal(await readFile(configPath, "utf8"), before);

  // Stage one toggle and save: only that capability changes.
  await registered.handler("", contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "0 of 11 enabled"),
    browserPermissionsRow("Model uploads", "Off"),
    "Back",
    "Back",
    "Back",
    "Save changes",
  ]));
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserPermissions.modelUploads, true);
  assert.equal(saved.web.browserPermissions.yolo, false);
  assert.equal(saved.web.browserPermissions.localNetworks, false);
  assert.equal(config.web!.browserPermissions.modelUploads, true);
});

test("enabling browser permissions presents risk-appropriate warnings; disabling does not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-browser-permissions-warn-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: false, review: { activeReviewers: [] } }));
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });

  const notices: Array<{ message: string; type?: string }> = [];
  const ctx = contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "0 of 11 enabled"),
    browserPermissionsRow("Model credential entry", "Off"),
    browserPermissionsRow("Local networks (human and model)", "Off"),
    browserPermissionsRow("Model uploads", "Off"),
    browserPermissionsRow("Model uploads", "On"), // disabling: no warning
    "Back",
    "Back",
    "Back",
    "Save changes",
  ]) as { ui: { notify: (message: string, type?: string) => void } };
  ctx.ui.notify = (message, type) => notices.push({ message, type });

  await registered.handler("", ctx);

  const warnings = notices.filter((notice) => notice.type === "warning");
  assert.equal(warnings.length, 3);
  assert.ok(warnings.some((notice) => notice.message.includes("masking alone does not protect secrets")));
  assert.ok(warnings.some((notice) => notice.message.includes("cloud metadata endpoints")));
  assert.ok(warnings.some((notice) => notice.message.includes("arbitrary host files")));
  // The submenu discloses where every capability is enforced (issue #27
  // runtime enforcement has landed: no capability stays pending).
  assert.ok(notices.some((notice) => notice.type === "info"
    && notice.message.includes("every capability is enforced")
    && notice.message.includes("per-origin device permission grants")
    && notice.message.includes("interactive egress broker")));
  assert.ok(notices.every((notice) => notice.type !== "error"));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserPermissions.modelCredentialEntry, true);
  assert.equal(saved.web.browserPermissions.localNetworks, true);
  assert.equal(saved.web.browserPermissions.modelUploads, false); // toggled on, then off
});

test("YOLO stays Off without an interactive confirmation dialog or when the human declines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-yolo-declined-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({ enabled: false, review: { activeReviewers: [] } }));

  // No confirm UI at all: enabling must fail closed and leave it Off.
  let config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  let registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const errors: string[] = [];
  const noConfirmCtx = contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "0 of 11 enabled"),
    browserPermissionsRow("YOLO / allow everything", "Off"),
    "Back",
    "Back",
    "Back",
    "Save changes",
  ]) as { ui: { confirm?: unknown; notify: (message: string, type?: string) => void } };
  delete noConfirmCtx.ui.confirm;
  noConfirmCtx.ui.notify = (message, type) => { if (type === "error") errors.push(message); };
  await registered.handler("", noConfirmCtx);
  assert.equal(errors.length, 1);
  assert.ok(errors[0]!.includes("interactive confirmation dialog"));
  let saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserPermissions.yolo, false);

  // Confirm UI present but the human declines: it stays Off and cancels clean.
  config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const before = await readFile(configPath, "utf8");
  const declinedNotices: string[] = [];
  const declinedCtx = contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "0 of 11 enabled"),
    browserPermissionsRow("YOLO / allow everything", "Off"),
    "Back",
    "Back",
    "Back",
    "Cancel",
  ], [], [], [false]) as { ui: { notify: (message: string, type?: string) => void } };
  declinedCtx.ui.notify = (message) => declinedNotices.push(message);
  await registered.handler("", declinedCtx);
  assert.equal(await readFile(configPath, "utf8"), before);
  assert.ok(declinedNotices.includes("YOLO stays Off."));
});

test("YOLO requires confirmation to enable, persists with saved values beneath it, and disables straightforwardly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-yolo-enable-"));
  const configPath = join(dir, "review-gate.json");
  // A pre-saved individual value that YOLO must preserve beneath the override.
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    web: { browserPermissions: { modelUploads: true } },
  }));

  // Enable with explicit confirmation.
  let config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  let registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const notices: Array<{ message: string; type?: string }> = [];
  let confirmTitle: string | undefined;
  // One ordered log of the native warning notice and the confirmation dialog.
  const events: string[] = [];
  const enableCtx = contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser"),
    webSettingsRow("Browser permissions", "1 of 11 enabled"),
    browserPermissionsRow("YOLO / allow everything", "Off"),
    "Back",
    "Back",
    "Back",
    "Save changes",
  ], [], [], [true]) as { ui: { confirm: (title: string, message: string) => Promise<boolean>; notify: (message: string, type?: string) => void } };
  enableCtx.ui.confirm = async (title, message) => {
    confirmTitle = title;
    events.push(`confirm:${message}`);
    return true;
  };
  enableCtx.ui.notify = (message, type) => {
    notices.push({ message, type });
    if (type === "warning") events.push(`warning:${message}`);
  };
  await registered.handler("", enableCtx);

  assert.equal(confirmTitle, "Enable YOLO / allow everything?");
  // Issue #653: the native host keeps the separate, unchanged warning notice
  // and then the short dialog — only a single-notice host combines them.
  assert.equal("settingsWarningConfirm" in enableCtx.ui, false, "a Pi host supplies no warning-confirm port");
  assert.deepEqual(events, [`warning:${YOLO_ENABLE_WARNING}`, `confirm:${YOLO_CONFIRM_MESSAGE}`],
    "the full warning notice precedes the unchanged confirmation message");
  assert.ok(!YOLO_CONFIRM_MESSAGE.includes(YOLO_ENABLE_WARNING), "the dialog message stays the short confirmation");
  const warnings = notices.filter((notice) => notice.type === "warning");
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.message.includes("cloud metadata addresses"));
  assert.ok(warnings[0]!.message.includes("bypasses per-action approval prompts"));
  let saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserPermissions.yolo, true);
  assert.equal(saved.web.browserPermissions.modelUploads, true); // preserved beneath YOLO
  assert.equal(config.web!.browserPermissions.yolo, true);

  // Disable: straightforward — no confirmation dialog may be required, and the
  // saved individual value becomes effective again exactly as stored.
  config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  let confirmCalls = 0;
  const disableNotices: string[] = [];
  const disableCtx = contextWithSelections([
    ...webToolsRows("50 MiB max download · headless browser · YOLO ON"),
    webSettingsRow("Browser permissions", "YOLO on"),
    browserPermissionsRow("YOLO / allow everything", "On"),
    "Back",
    "Back",
    "Back",
    "Save changes",
  ]) as { ui: { confirm: (title: string, message: string) => Promise<boolean>; notify: (message: string, type?: string) => void } };
  disableCtx.ui.confirm = async () => { confirmCalls++; throw new Error("disabling YOLO must not require confirmation"); };
  disableCtx.ui.notify = (message) => disableNotices.push(message);
  await registered.handler("", disableCtx);

  assert.equal(confirmCalls, 0);
  assert.ok(disableNotices.includes("YOLO disabled; the saved individual browser permissions are effective again."));
  saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(saved.web.browserPermissions.yolo, false);
  assert.equal(saved.web.browserPermissions.modelUploads, true);
});

test("/review-settings aligns every settings value column from the full label set", async () => {
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    execution: {},
  });
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath: "/unused/review-gate.json" });
  let rootRows: string[] = [];
  let retryRows: string[] = [];
  let webRows: string[] = [];
  let selection = 0;
  let toolsVisits = 0;

  await registered.handler("", {
    scopedModels: [],
    ui: {
      async select(title: string, options: string[]) {
        if (title === "Review settings") {
          const rootSelection = selection++;
          if (rootSelection === 0) {
            rootRows = options.slice(0, ROOT_SETTING_LABELS.length);
            return rootSettingsRow("Retry policy", "2 retries · 1s base");
          }
          if (rootSelection === 1) return rootToolsRow("On", "50 MiB max download · headless browser");
          return undefined;
        }
        if (title === "Tools") {
          return toolsVisits++ === 0 ? toolsSettingsRow("Web", "50 MiB max download · headless browser") : undefined;
        }
        if (title === "Executor retry policy") {
          retryRows = options.slice(0, RETRY_SETTING_LABELS.length);
          return undefined;
        }
        if (title === "Web settings") {
          webRows = options.slice(0, WEB_SETTING_LABELS.length);
          return undefined;
        }
        return undefined;
      },
      notify() {},
    },
  });

  assertAlignedValueColumn(rootRows, ROOT_SETTING_LABELS);
  assertAlignedValueColumn(retryRows, RETRY_SETTING_LABELS);
  assertAlignedValueColumn(webRows, WEB_SETTING_LABELS);
});

test("switching a worker model normalizes stale route reasoning to a supported level", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-switch-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "openai-codex/gpt-5.6-nano";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    // This test exercises settings serialization, not executable discovery.
    // Keep the master gate disabled so it is portable to hosts where the
    // pi launcher is not installed on PATH.
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "high" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: restrictedReasoningModel("openai-codex", "gpt-5.6-nano", ["off", "minimal"]) },
  ];
  const errors: string[] = [];
  const ctx = contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-nano [openai-codex]",
    "Back",
    "Back",
    // The displayed level must already be the supported fallback, not the stale stored value.
    rootSettingsRow("Execution priority", "gpt-5.6-nano"),
    "1. gpt-5.6-nano [openai-codex] · Minimal · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped) as { ui: { notify: (message: string, type?: string) => void } };
  ctx.ui.notify = (message, type) => { if (type === "error") errors.push(message); };

  await registered.handler("", ctx);

  assert.deepEqual(errors, []);
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    [resourceId]: {
      selection: { source: "pi", model: nextModel },
      maxConcurrent: 1,
    },
  });
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "minimal" }],
    research: [{ resourceId, thinkingLevel: "minimal" }],
  });
  // Effective launch resolution must agree with the persisted values.
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }

  // Reopen and restart: the normalized choice is displayed consistently and a
  // second save is idempotent.
  const reopened = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const reopenedBefore = await readFile(configPath, "utf8");
  const reopenedRegistered = commandHarness();
  registerReviewSettings({ pi: reopenedRegistered.pi, config: reopened, configPath });
  await reopenedRegistered.handler("", contextWithSelections([
    rootSettingsRow("Execution priority", "gpt-5.6-nano"),
    "1. gpt-5.6-nano [openai-codex] · Minimal · shared max 1",
    "Back",
    "Back",
    rootSettingsRow("Research priority", "gpt-5.6-nano"),
    "1. gpt-5.6-nano [openai-codex] · Minimal · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));
  assert.equal(await readFile(configPath, "utf8"), reopenedBefore);
});

test("switching a worker model discards prior reasoning even when the new model supports it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-preserve-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "openai-codex/gpt-5.6-nova";
  const otherModel = "openai-codex/gpt-5.6-sol";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  const otherResourceId = executorEntryId({ source: "pi", model: otherModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: {
        [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 },
        [otherResourceId]: { selection: { source: "pi", model: otherModel }, maxConcurrent: 2 },
      },
      routes: {
        execute: [{ resourceId, thinkingLevel: "medium" }, { resourceId: otherResourceId, thinkingLevel: "xhigh" }],
        research: [{ resourceId }, { resourceId: otherResourceId, thinkingLevel: "max" }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
    { model: reasoningModel("openai-codex", "gpt-5.6-nova") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "2 models · 3 slots"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-nova [openai-codex]",
    "Back",
    "Back",
    // The switched resource displays the new model's own default, not the prior level.
    rootSettingsRow("Execution priority", "gpt-5.6-nova → gpt-5.6-sol"),
    "1. gpt-5.6-nova [openai-codex] · High · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(Object.values(saved.execution.workerResources as Record<string, { selection: { model?: string } }>).map((entry) => entry.selection), [
    { source: "pi", model: nextModel },
    { source: "pi", model: otherModel },
  ]);
  // The previous model's level is never carried over, even though the new model
  // supports it: both retained entries take the new model's own default. The
  // unrelated resource's explicit overrides are untouched.
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "high" }, { resourceId: otherResourceId, thinkingLevel: "xhigh" }],
    research: [{ resourceId, thinkingLevel: "high" }, { resourceId: otherResourceId, thinkingLevel: "max" }],
  });
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }
});

test("switching a worker model selects the new model's pinned reasoning over a supported prior level", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-pinned-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "openai-codex/gpt-5.6-low";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "high" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    // Pinned to low while still supporting the prior high level.
    { model: restrictedReasoningModel("openai-codex", "gpt-5.6-low", ["off", "minimal", "low", "medium", "high"]), thinkingLevel: "low" },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-low [openai-codex]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "gpt-5.6-low"),
    "1. gpt-5.6-low [openai-codex] · Low · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    [resourceId]: {
      selection: { source: "pi", model: nextModel },
      maxConcurrent: 1,
    },
  });
  // The new model's configured/pinned reasoning governs both routes even though
  // it also supports the prior level.
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "low" }],
    research: [{ resourceId, thinkingLevel: "low" }],
  });
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }

  // Reopen and restart: the paired choice displays consistently and a second
  // save is idempotent.
  const reopened = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const reopenedBefore = await readFile(configPath, "utf8");
  const reopenedRegistered = commandHarness();
  registerReviewSettings({ pi: reopenedRegistered.pi, config: reopened, configPath });
  await reopenedRegistered.handler("", contextWithSelections([
    rootSettingsRow("Execution priority", "gpt-5.6-low"),
    "1. gpt-5.6-low [openai-codex] · Low · shared max 1",
    "Back",
    "Back",
    rootSettingsRow("Research priority", "gpt-5.6-low"),
    "1. gpt-5.6-low [openai-codex] · Low · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));
  assert.equal(await readFile(configPath, "utf8"), reopenedBefore);
});

test("switching a worker from a minimal-only model selects the new model's own default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-default-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-nano";
  const nextModel = "openai-codex/gpt-5.6-sol";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "minimal" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: restrictedReasoningModel("openai-codex", "gpt-5.6-nano", ["off", "minimal"]) },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-nano [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-nano [openai-codex]"),
    "gpt-5.6-sol [openai-codex]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "gpt-5.6-sol"),
    "1. gpt-5.6-sol [openai-codex] · High · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // The prior model's minimal level is not carried over: with no pinned value on
  // the new model, its own supported default governs both routes.
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "high" }],
    research: [{ resourceId, thinkingLevel: "high" }],
  });
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }
});

test("switching a worker to a single-level model normalizes both routes to that level", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-single-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "openai-codex/gpt-5.6-solo";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "high" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: restrictedReasoningModel("openai-codex", "gpt-5.6-solo", ["medium"]) },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-solo [openai-codex]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "gpt-5.6-solo"),
    "1. gpt-5.6-solo [openai-codex] · Medium · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "medium" }],
    research: [{ resourceId, thinkingLevel: "medium" }],
  });
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }
});

test("switching a worker to a model without configurable reasoning normalizes to off", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-none-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "llamacpp/local-7b";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "high" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: { provider: "llamacpp", id: "local-7b", reasoning: false } },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "local-7b [llamacpp]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "local-7b"),
    "1. local-7b [llamacpp] · Off · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId, thinkingLevel: "off" }],
    research: [{ resourceId, thinkingLevel: "off" }],
  });
  for (const kind of ["execute", "research"] as const) {
    assertEffectiveReasoningSupported(saved, scoped, kind);
  }
});

test("switching a worker to an external agent drops its reasoning overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-reasoning-external-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      "fake": {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1" }
      }
    },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      routes: {
        execute: [{ resourceId, thinkingLevel: "high" }],
        research: [{ resourceId }],
      },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [{ model: reasoningModel("openai-codex", "gpt-5.6-luna") }];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "fake [run-as-binary]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "fake"),
    "1. fake [run-as-binary] · Configured by agent · shared max 1",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    [resourceId]: {
      selection: { source: "external", id: "fake" },
      maxConcurrent: 1,
    },
  });
  // External agents own their configuration; the stale pi reasoning override is
  // dropped, and the non-research-capable agent leaves the research route empty.
  assert.deepEqual(saved.execution.routes, {
    execute: [{ resourceId }],
    research: [],
  });
});

test("adding a model cannot overwrite a stable key whose resource was switched to another model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-add-collision-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const switchedModel = "openai-codex/gpt-5.6-sol";
  // The resource was created for priorModel and then switched: it keeps its
  // stable generated key while serving the new model.
  const stableKey = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [stableKey]: { selection: { source: "pi", model: switchedModel }, maxConcurrent: 2 } },
      routes: { execute: [{ resourceId: stableKey, thinkingLevel: "high" }] },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];
  const errors: string[] = [];
  const ctx = contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 2 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "Back",
    "Save changes",
  ], scoped) as { ui: { notify: (message: string, type?: string) => void } };
  ctx.ui.notify = (message, type) => { if (type === "error") errors.push(message); };

  await registered.handler("", ctx);

  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /already belongs to another resource/);
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // Identity, capacity, and route references of the switched resource survive.
  assert.deepEqual(saved.execution.workerResources, {
    [stableKey]: { selection: { source: "pi", model: switchedModel }, maxConcurrent: 2 },
  });
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId: stableKey, thinkingLevel: "high" }]);
});

test("adding a run-as-binary resource then switching it to Pi enrolls research with the final selection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-add-transition-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      fake: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" } },
    },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [{ model: reasoningModel("openai-codex", "gpt-5.6-sol") }];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "fake [run-as-binary]",
    "1  current",
    "1. fake [run-as-binary] · shared max 1",
    executorEntryRow("Model", "fake [run-as-binary]"),
    "gpt-5.6-sol [openai-codex]",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    "external-fake": { selection: { source: "pi", model: "openai-codex/gpt-5.6-sol" }, maxConcurrent: 1 },
  });
  // Enrollment follows the final selection: the resource is research-capable
  // now, so both roles carry it with the final model's default reasoning.
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId: "external-fake", thinkingLevel: "high" }]);
  assert.deepEqual(saved.execution.routes.research, [{ resourceId: "external-fake", thinkingLevel: "high" }]);
});

test("changing an existing resource's model never enrolls it into an excluded route", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-exclusion-"));
  const configPath = join(dir, "review-gate.json");
  const priorModel = "openai-codex/gpt-5.6-luna";
  const nextModel = "openai-codex/gpt-5.6-sol";
  const resourceId = executorEntryId({ source: "pi", model: priorModel });
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {
      workerResources: { [resourceId]: { selection: { source: "pi", model: priorModel }, maxConcurrent: 1 } },
      // Research route intentionally omits this preexisting resource.
      routes: { execute: [{ resourceId, thinkingLevel: "high" }] },
    },
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-sol [openai-codex]",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.execution.workerResources, {
    [resourceId]: { selection: { source: "pi", model: nextModel }, maxConcurrent: 1 },
  });
  // The explicit exclusion survives the model change; only reasoning re-pairs.
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId, thinkingLevel: "high" }]);
  assert.deepEqual(saved.execution.routes.research, []);
});

test("an explicit exclusion of a newly added resource sticks across later pool edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-new-exclusion-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [{ model: reasoningModel("openai-codex", "gpt-5.6-luna") }];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "Back",
    rootSettingsRow("Research priority", "gpt-5.6-luna"),
    "1. gpt-5.6-luna [openai-codex] · High · shared max 1",
    "Exclude from this route",
    "Back",
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  const resourceId = executorEntryId({ source: "pi", model: "openai-codex/gpt-5.6-luna" });
  // The explicit exclusion survives re-entering the pool editor without a
  // model change; execution enrollment from the Add is untouched.
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId, thinkingLevel: "high" }]);
  assert.deepEqual(saved.execution.routes.research, []);
});

test("an explicit exclusion of a session-added resource survives a later model change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-exclusion-model-change-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "Back",
    rootSettingsRow("Research priority", "gpt-5.6-luna"),
    "1. gpt-5.6-luna [openai-codex] · High · shared max 1",
    "Exclude from this route",
    "Back",
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-sol [openai-codex]",
    "Back",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // The stable identity key (derived from the Add-time selection) is
  // preserved across the model switch; only the selection changes.
  const stableId = executorEntryId({ source: "pi", model: "openai-codex/gpt-5.6-luna" });
  assert.deepEqual(saved.execution.workerResources, {
    [stableId]: { selection: { source: "pi", model: "openai-codex/gpt-5.6-sol" }, maxConcurrent: 1 },
  });
  // The explicit exclusion sticks: the resource existed when this pool visit
  // opened, so its model change never re-enrolls it into Research. Execution
  // stays enrolled from the Add, with reasoning re-paired to the changed
  // model's default.
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId: stableId, thinkingLevel: "high" }]);
  assert.deepEqual(saved.execution.routes.research, []);
});

test("an explicit per-route thinking level survives re-entering the pool editor without a model change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-level-visit-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [{ model: reasoningModel("openai-codex", "gpt-5.6-luna") }];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "Back",
    rootSettingsRow("Execution priority", "gpt-5.6-luna"),
    "1. gpt-5.6-luna [openai-codex] · High · shared max 1",
    "Thinking  High",
    "Max",
    "Back",
    "Back",
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  const resourceId = executorEntryId({ source: "pi", model: "openai-codex/gpt-5.6-luna" });
  // The explicit Max survives the pool re-visit; the untouched research
  // route keeps the Add-time default.
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId, thinkingLevel: "max" }]);
  assert.deepEqual(saved.execution.routes.research, [{ resourceId, thinkingLevel: "high" }]);
});

test("an explicit per-route thinking level survives a pool re-visit after an earlier model switch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-level-switch-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scopedModels = [
    { model: reasoningModel("openai-codex", "gpt-5.6-luna") },
    { model: reasoningModel("openai-codex", "gpt-5.6-sol") },
  ];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    executorEntryRow("Model", "gpt-5.6-luna [openai-codex]"),
    "gpt-5.6-sol [openai-codex]",
    "Back",
    "Back",
    rootSettingsRow("Execution priority", "gpt-5.6-sol"),
    "1. gpt-5.6-sol [openai-codex] · High · shared max 1",
    "Thinking  High",
    "Max",
    "Back",
    "Back",
    rootSettingsRow("Worker resources", "1 model · 1 slot"),
    "Back",
    "Save changes",
  ], scopedModels));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  // Stable identity key survives the switch; the explicit Max set after the
  // switch survives the later pool re-visit.
  const stableId = executorEntryId({ source: "pi", model: "openai-codex/gpt-5.6-luna" });
  assert.deepEqual(saved.execution.workerResources, {
    [stableId]: { selection: { source: "pi", model: "openai-codex/gpt-5.6-sol" }, maxConcurrent: 1 },
  });
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId: stableId, thinkingLevel: "max" }]);
  assert.deepEqual(saved.execution.routes.research, [{ resourceId: stableId, thinkingLevel: "high" }]);
});

test("add/remove/re-add of one worker resource keeps exactly one route entry per role", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-settings-readd-"));
  const configPath = join(dir, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    enabled: false,
    review: { activeReviewers: [] },
    execution: {},
  }), "utf8");
  const config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  const registered = commandHarness();
  registerReviewSettings({ pi: registered.pi, config, configPath });
  const scoped = [{ model: reasoningModel("openai-codex", "gpt-5.6-luna") }];

  await registered.handler("", contextWithSelections([
    rootSettingsRow("Worker resources", "0 models · 0 slots"),
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "1. gpt-5.6-luna [openai-codex] · shared max 1",
    "Remove",
    "Add worker resource",
    "gpt-5.6-luna [openai-codex]",
    "1  current",
    "Back",
    "Save changes",
  ], scoped));

  const saved = JSON.parse(await readFile(configPath, "utf8"));
  const resourceId = executorEntryId({ source: "pi", model: "openai-codex/gpt-5.6-luna" });
  assert.deepEqual(saved.execution.workerResources, {
    [resourceId]: { selection: { source: "pi", model: "openai-codex/gpt-5.6-luna" }, maxConcurrent: 1 },
  });
  assert.deepEqual(saved.execution.routes.execute, [{ resourceId, thinkingLevel: "high" }]);
  assert.deepEqual(saved.execution.routes.research, [{ resourceId, thinkingLevel: "high" }]);
});

function assertEffectiveReasoningSupported(savedConfig: unknown, scopedModels: unknown[], kind: "execute" | "research"): void {
  const config = normalizeConfig(savedConfig);
  const choices = scopedModelChoices({ scopedModels })!;
  for (const entry of resolvedWorkerRoute(config, kind)) {
    const selection = entry.selection;
    if (selection.source !== "pi") continue;
    const choice = choices.find((candidate) => candidate.model === selection.model);
    assert.ok(choice, `effective ${kind} model is scoped: ${selection.model}`);
    assert.ok(
      selection.thinkingLevel === undefined || choice.supportedThinkingLevels.includes(selection.thinkingLevel),
      `effective ${kind} reasoning ${String(selection.thinkingLevel)} is supported by ${selection.model}`,
    );
  }
}

const REVIEW_SETTING_LABELS = [
  "Automatic primary review (Pi)",
  "Automatic primary review (Claude Code)",
  "Automatic primary review (Codex)",
  "Automatic subtask review",
  "Review landed changes",
  "Primary reviewers",
  "Subtask reviewers",
] as const;

function reviewSettingsRow(label: typeof REVIEW_SETTING_LABELS[number], value: string): string {
  const group = label.startsWith("Automatic primary review (")
    ? REVIEW_SETTING_LABELS.slice(0, 3)
    : REVIEW_SETTING_LABELS.slice(3);
  return alignedTestRow(label, value, group);
}

const ROOT_SETTING_LABELS = [
  "Operating mode",
  "Mode cycle hotkey",
  "Worker resources",
  "External workers",
  "Execution priority",
  "Research priority",
  "Reviewers",
  "Timeouts",
  "Review policy",
  "Retention",
  "Global concurrency",
  "Retry policy",
  "Subtasks",
  "Tools",
  "Scheduled tasks",
] as const;

const TOOLS_SETTING_LABELS = [
  "Top-level tools",
  "Executor tools",
  "Deferred Pi tools",
  "YouShouldKnow notices",
  "Completion guidance",
  "Web",
] as const;

function toolsSettingsRow(label: typeof TOOLS_SETTING_LABELS[number], value: string): string {
  return alignedTestRow(label, value, TOOLS_SETTING_LABELS);
}

function rootToolsRow(deferred: "On" | "Off", webValue: string): string {
  return rootSettingsRow("Tools", `0 top-level denied · 0 executor denied · deferred ${deferred} · ${webValue}`);
}

/** Root Tools row plus the Tools submenu's Web row for one Web summary. */
function webToolsRows(webValue: string): [string, string] {
  return [rootToolsRow("On", webValue), toolsSettingsRow("Web", webValue)];
}

const RETRY_SETTING_LABELS = [
  "Retries after initial attempt",
  "Base delay",
  "Maximum delay",
  "Same-incident repeat limit",
  "Delay jitter",
] as const;

const WEB_SETTING_LABELS = ["Maximum download", "Browser interaction approval", "Browser idle expiry", "Download retention", "Browser visibility", "Browser permissions"] as const;

const BROWSER_PERMISSION_LABELS = [
  "Model credential entry",
  "Model credential submission",
  "Model uploads",
  "Model download saving",
  "Model clipboard read/write",
  "Model camera",
  "Model microphone",
  "Model geolocation",
  "Model service workers",
  "Model popup restriction override",
  "Local networks (human and model)",
  "YOLO / allow everything",
] as const;

function rootSettingsRow(label: typeof ROOT_SETTING_LABELS[number], value: string): string {
  return alignedTestRow(label, value, ROOT_SETTING_LABELS);
}

function retrySettingsRow(label: typeof RETRY_SETTING_LABELS[number], value: string): string {
  return alignedTestRow(label, value, RETRY_SETTING_LABELS);
}

function webSettingsRow(label: typeof WEB_SETTING_LABELS[number], value: string): string {
  return alignedTestRow(label, value, WEB_SETTING_LABELS);
}

function browserPermissionsRow(label: typeof BROWSER_PERMISSION_LABELS[number], value: string): string {
  return alignedTestRow(label, value, BROWSER_PERMISSION_LABELS);
}

const RETENTION_SUBMENU_LABELS = ["Bundle retention", "Wave artifact cleanup age", "Spawned Pi sessions"] as const;

function retentionSubmenuRow(label: typeof RETENTION_SUBMENU_LABELS[number], value: string): string {
  return alignedTestRow(label, value, RETENTION_SUBMENU_LABELS);
}

const SUBTASKS_SUBMENU_LABELS = ["Subtask notifications", "Subtasks view", "Subtask task IDs", "Subtask model selection", "Worker messages"] as const;

function subtasksSubmenuRow(label: typeof SUBTASKS_SUBMENU_LABELS[number], value: string): string {
  return alignedTestRow(label, value, SUBTASKS_SUBMENU_LABELS);
}

/** The grouped root **Subtasks** row for its staged values (issue #659). */
function rootSubtasksRow(
  notifications: "Quiet" | "Noisy",
  view: "Expanded" | "Collapsed",
  taskIds: "shown" | "hidden",
  modelSelection: "On" | "Off" = "Off",
  workerMessages: "On" | "Off" = "On",
): string {
  return rootSettingsRow("Subtasks", `${notifications} · ${view} · IDs ${taskIds} · model selection ${modelSelection} · worker messages ${workerMessages}`);
}

function alignedTestRow(label: string, value: string, labels: readonly string[]): string {
  const width = Math.max(...labels.map((candidate) => candidate.length));
  return `${label.padEnd(width)}  ${value}`;
}

function assertAlignedValueColumn(rows: string[], labels: readonly string[]): void {
  assert.equal(rows.length, labels.length);
  const expectedColumn = Math.max(...labels.map((label) => label.length)) + 2;
  rows.forEach((row, index) => {
    const label = labels[index];
    const valueOffset = row.slice(label.length).search(/\S/);
    assert.equal(label.length + valueOffset, expectedColumn, row);
  });
}

function commandHarness(): {
  pi: { registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }): void };
  handler: (args: string, ctx: unknown) => Promise<void>;
} {
  let handler: ((args: string, ctx: unknown) => unknown) | undefined;
  return {
    pi: {
      registerCommand(name, options) {
        if (name === "review-settings") handler = options.handler;
      },
    },
    handler: async (args, ctx) => {
      assert.ok(handler);
      await handler(args, ctx);
    },
  };
}

function contextWithSelections(
  values: Array<string | undefined>,
  scopedModels: unknown[] = [],
  inputs: Array<string | undefined> = [],
  confirms: Array<boolean> = [],
): unknown {
  let index = 0;
  let inputIndex = 0;
  let confirmIndex = 0;
  return {
    scopedModels,
    ui: {
      async select(_title: string, options: string[]) {
        const value = values[index++];
        if (value !== undefined) assert.ok(options.includes(value), `missing selection ${value}: ${options.join(" | ")}`);
        return value;
      },
      async input() {
        return inputs[inputIndex++];
      },
      async confirm(_title: string, _message: string) {
        return confirms[confirmIndex++] ?? false;
      },
      notify() {},
    },
  };
}

function reasoningModel(provider: string, id: string): Record<string, unknown> {
  return {
    provider,
    id,
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  };
}

function restrictedReasoningModel(
  provider: string,
  id: string,
  supported: Array<"off" | "minimal" | "low" | "medium" | "high">,
): Record<string, unknown> {
  const thinkingLevelMap: Record<string, unknown> = {};
  for (const level of ["off", "minimal", "low", "medium", "high"] as const) {
    if (!supported.includes(level)) thinkingLevelMap[level] = null;
  }
  return { provider, id, reasoning: true, thinkingLevelMap };
}

function executorEntryRow(label: string, value: string): string {
  const width = Math.max("Model".length, "Maximum concurrency".length);
  return `${label.padEnd(width)}  ${value}`;
}
