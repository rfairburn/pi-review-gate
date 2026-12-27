import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BROWSER_PERMISSION_FIELDS,
  DEFAULT_CONFIG,
  activeExternalExecutor,
  automaticReviewEnabled,
  deferredPiToolsEnabled,
  workerMessagesEnabled,
  duplicateReviewerSelectionsFor,
  unresolvedReviewerSelectionsFor,
  loadConfig,
  materializeReviewConfig,
  MAX_WEB_CACHE_BYTES,
  MAX_WEB_CACHE_ENTRIES,
  MAX_WEB_OUTPUT_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  normalizeConfig,
  internalReviewerId,
  executorAgentFingerprint,
  executorEntryId,
  resolvedExternalAgent,
  resolveReviewers,
  reviewerConfigFingerprint,
  type DeciderConfig,
  resolvedExecutorPool,
  resolvedWorkerResources,
  resolvedWorkerRoute,
} from "../src/config";

test("loadConfig prefers PI_REVIEW_GATE_CONFIG", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-config-"));
  try {
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
enabled: true,
externalAgents: {
  "fake": {
    adapter: "generic-cli",
    command: "node",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
          { source: "external", id: "fake" }
        ] },
      }),
      "utf8",
    );

    const loaded = loadConfig({
      PI_REVIEW_GATE_CONFIG: path,
    });

    assert.equal(loaded.path, path);
    assert.equal(loaded.config.enabled, true);
    assert.deepEqual(resolveReviewers(loaded.config).reviewers.map((reviewer) => reviewer.id), ["fake"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig supports PI_REVIEW_GATE_DISABLED", () => {
  const loaded = loadConfig({
    PI_REVIEW_GATE_DISABLED: "1",
  });

  assert.equal(loaded.config.enabled, false);
  assert.equal(loaded.disabledReason, "PI_REVIEW_GATE_DISABLED is set");
});

test("browser interaction approval defaults to Ask and rejects every invalid configured value", () => {
  assert.equal(normalizeConfig({}).web!.browserInteractionApproval, "ask");
  assert.equal(normalizeConfig({ web: {} }).web!.browserInteractionApproval, "ask");
  for (const policy of ["ask", "automatically-accept", "automatically-deny"]) {
    assert.equal(normalizeConfig({ web: { browserInteractionApproval: policy } }).web!.browserInteractionApproval, policy);
  }
  for (const policy of [null, false, true, 0, [], {}, "", "Ask", "accept", "allow", "automatically_accept"]) {
    assert.throws(() => normalizeConfig({ web: { browserInteractionApproval: policy } }), /web.browserInteractionApproval must be/);
  }
});

test("browser idle expiry defaults to 15 and accepts 0 to disable", () => {
  for (const input of [{}, { web: {} }, { web: { browserIdleExpiryMinutes: undefined } }]) {
    assert.equal(normalizeConfig(input).web!.browserIdleExpiryMinutes, 15);
  }
  for (const minutes of [0, 1, 30, Number.MAX_SAFE_INTEGER]) {
    assert.equal(normalizeConfig({ web: { browserIdleExpiryMinutes: minutes } }).web!.browserIdleExpiryMinutes, minutes);
  }
  for (const minutes of [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, "15", "0", false]) {
    assert.throws(() => normalizeConfig({ web: { browserIdleExpiryMinutes: minutes } }), /web.browserIdleExpiryMinutes must be a non-negative safe integer/);
  }
});

test("browser download retention defaults to 8 and accepts 0 to disable count-based eviction", () => {
  for (const input of [{}, { web: {} }, { web: { browserDownloadRetention: undefined } }]) {
    assert.equal(normalizeConfig(input).web!.browserDownloadRetention, 8);
  }
  for (const retention of [0, 1, 8, Number.MAX_SAFE_INTEGER]) {
    assert.equal(normalizeConfig({ web: { browserDownloadRetention: retention } }).web!.browserDownloadRetention, retention);
  }
  for (const value of [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, "8", "0", false]) {
    assert.throws(() => normalizeConfig({ web: { browserDownloadRetention: value } }), /web.browserDownloadRetention must be a non-negative safe integer/);
  }
});

test("browser permissions default fully off and validate every field strictly", () => {
  const defaults = normalizeConfig({}).web!.browserPermissions;
  for (const field of BROWSER_PERMISSION_FIELDS) assert.equal(defaults[field], false);
  for (const field of BROWSER_PERMISSION_FIELDS) {
    const config = normalizeConfig({ web: { browserPermissions: { [field]: true } } });
    assert.equal(config.web!.browserPermissions[field], true);
    for (const other of BROWSER_PERMISSION_FIELDS) {
      if (other !== field) assert.equal(config.web!.browserPermissions[other], false);
    }
  }
  for (const value of [null, 0, 1, "true", "on", [], {}]) {
    assert.throws(
      () => normalizeConfig({ web: { browserPermissions: { yolo: value } } }),
      /web.browserPermissions.yolo must be a boolean/,
    );
  }
  assert.throws(
    () => normalizeConfig({ web: { browserPermissions: "yolo" } }),
    /web.browserPermissions must be an object/,
  );
});

test("unknown browser permission keys are ignored and never grant capabilities", () => {
  const config = normalizeConfig({
    web: { browserPermissions: { unrestricted: true, modelUploads: true } },
  });
  assert.equal(config.web!.browserPermissions.modelUploads, true);
  assert.equal(config.web!.browserPermissions.yolo, false);
  assert.equal((config.web!.browserPermissions as unknown as Record<string, unknown>).unrestricted, undefined);
});

test("native web tooling has bounded defaults and validates overrides", () => {
  const defaults = normalizeConfig({}).web!;
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.search.provider, "ddgs");
  assert.equal(defaults.search.maxResults, 10);
  assert.equal(defaults.fetch.maxDownloadBytes, 50 * 1024 * 1024);
  assert.equal(defaults.fetch.maxOutputChars, 12_000);
  assert.equal(defaults.fetch.cacheMaxEntries, 32);
  assert.equal(defaults.fetch.cacheMaxBytes, 64 * 1024 * 1024);

  const configured = normalizeConfig({ web: {
    search: { timeoutMs: 1234, maxResults: 7 },
    fetch: { maxDownloadBytes: 75 * 1024 * 1024, maxOutputChars: 9000, cacheMaxEntries: 4 },
  } }).web!;
  assert.equal(configured.search.timeoutMs, 1234);
  assert.equal(configured.search.maxResults, 7);
  assert.equal(configured.fetch.maxDownloadBytes, 75 * 1024 * 1024);
  assert.equal(configured.fetch.maxOutputChars, 9000);
  assert.equal(configured.fetch.cacheMaxEntries, 4);
  assert.equal(normalizeConfig({ web: { search: { provider: "duckduckgo" } } }).web!.search.provider, "ddgs");
  assert.throws(() => normalizeConfig({ web: { search: { provider: "unknown" } } }), /provider must be ddgs/);
  assert.throws(() => normalizeConfig({ web: { fetch: { cacheMaxBytes: 0 } } }), /web\.fetch\.cacheMaxBytes/);
});

test("native web resource limits accept exact caps and reject oversized values", () => {
  const atMaximum = normalizeConfig({
    web: {
      search: { maxResults: MAX_WEB_SEARCH_RESULTS },
      fetch: {
        maxOutputChars: MAX_WEB_OUTPUT_CHARS,
        cacheMaxBytes: MAX_WEB_CACHE_BYTES,
        cacheMaxEntries: MAX_WEB_CACHE_ENTRIES,
      },
    },
  }).web!;

  assert.equal(atMaximum.search.maxResults, MAX_WEB_SEARCH_RESULTS);
  assert.equal(atMaximum.fetch.maxOutputChars, MAX_WEB_OUTPUT_CHARS);
  assert.equal(atMaximum.fetch.cacheMaxBytes, MAX_WEB_CACHE_BYTES);
  assert.equal(atMaximum.fetch.cacheMaxEntries, MAX_WEB_CACHE_ENTRIES);

  const cases = [
    ["web.search.maxResults", { web: { search: { maxResults: MAX_WEB_SEARCH_RESULTS + 1 } } }],
    ["web.fetch.maxOutputChars", { web: { fetch: { maxOutputChars: MAX_WEB_OUTPUT_CHARS + 1 } } }],
    ["web.fetch.cacheMaxBytes", { web: { fetch: { cacheMaxBytes: MAX_WEB_CACHE_BYTES + 1 } } }],
    ["web.fetch.cacheMaxEntries", { web: { fetch: { cacheMaxEntries: MAX_WEB_CACHE_ENTRIES + 1 } } }],
  ] as const;

  for (const [field, value] of cases) {
    assert.throws(() => normalizeConfig(value), new RegExp(`${field} must be between 1 and`), field);
  }

  assert.throws(() => normalizeConfig({ web: { search: { maxResults: 1_000_000_000 } } }), /web\.search\.maxResults must be between 1 and/);
  assert.throws(() => normalizeConfig({ web: { fetch: { maxOutputChars: 1_000_000_000 } } }), /web\.fetch\.maxOutputChars must be between 1 and/);
  assert.throws(() => normalizeConfig({ web: { fetch: { cacheMaxBytes: 1_000_000_000 } } }), /web\.fetch\.cacheMaxBytes must be between 1 and/);
  assert.throws(() => normalizeConfig({ web: { fetch: { cacheMaxEntries: 1_000_000_000 } } }), /web\.fetch\.cacheMaxEntries must be between 1 and/);
});

test("YouShouldKnow notice availability and completion guidance are independent strict default-on settings", () => {
  assert.deepEqual(DEFAULT_CONFIG.youShouldKnow, { enabled: true, completionGuidance: true });
  for (const value of [undefined, {}, { enabled: true }, { completionGuidance: true }]) {
    assert.deepEqual(normalizeConfig({ youShouldKnow: value }).youShouldKnow, { enabled: true, completionGuidance: true });
  }
  assert.deepEqual(normalizeConfig({ youShouldKnow: { enabled: false } }).youShouldKnow, {
    enabled: false,
    completionGuidance: true,
  });
  assert.deepEqual(normalizeConfig({ youShouldKnow: { completionGuidance: false } }).youShouldKnow, {
    enabled: true,
    completionGuidance: false,
  });
  assert.deepEqual(normalizeConfig({ youShouldKnow: { enabled: false, completionGuidance: false } }).youShouldKnow, {
    enabled: false,
    completionGuidance: false,
  });
  for (const value of [null, false, true, 0, "on", []]) {
    assert.throws(() => normalizeConfig({ youShouldKnow: value }), /youShouldKnow must be an object/);
  }
  for (const field of ["enabled", "completionGuidance"] as const) {
    for (const value of [null, 0, 1, "true", "off", []]) {
      assert.throws(
        () => normalizeConfig({ youShouldKnow: { [field]: value } }),
        new RegExp(`youShouldKnow\\.${field} must be a boolean`),
      );
    }
  }
});

test("normalizeConfig preserves the global subtasks view preference", () => {
  const config = normalizeConfig({ enabled: true, ui: { subtasksViewExpanded: true } });
  assert.equal(config.ui?.subtasksViewExpanded, true);
  assert.equal(materializeReviewConfig(config, []).ui, undefined, "UI state is not frozen into a conversation review window");
  assert.throws(
    () => normalizeConfig({ enabled: true, ui: { subtasksViewExpanded: "yes" } }),
    /ui\.subtasksViewExpanded must be a boolean/,
  );
});

test("normalizeConfig defaults subtask activity task IDs off and preserves an explicit choice", () => {
  // Absent means off: a config predating #229 gains no key and hides the prefix.
  assert.equal(normalizeConfig({ enabled: true }).ui?.showSubtaskTaskIds, undefined);
  assert.equal(normalizeConfig({ enabled: true, ui: {} }).ui?.showSubtaskTaskIds, undefined);
  assert.equal(normalizeConfig({ enabled: true, ui: { showSubtaskTaskIds: false } }).ui?.showSubtaskTaskIds, false);
  const shown = normalizeConfig({ enabled: true, ui: { showSubtaskTaskIds: true } });
  assert.equal(shown.ui?.showSubtaskTaskIds, true);
  assert.equal(materializeReviewConfig(shown, []).ui, undefined, "UI state is not frozen into a conversation review window");
  assert.throws(
    () => normalizeConfig({ enabled: true, ui: { showSubtaskTaskIds: "yes" } }),
    /ui\.showSubtaskTaskIds must be a boolean/,
  );
});

test("deferred Pi-native tools default on and require a boolean override", () => {
  assert.equal(deferredPiToolsEnabled(normalizeConfig({ enabled: true })), true);
  assert.equal(normalizeConfig({ enabled: true, execution: {} }).execution?.deferredPiTools, true);
  assert.equal(
    deferredPiToolsEnabled(normalizeConfig({ enabled: true, execution: { deferredPiTools: false } })),
    false,
  );
  assert.throws(
    () => normalizeConfig({ enabled: true, execution: { deferredPiTools: "off" } }),
    /execution\.deferredPiTools must be a boolean/,
  );
});

test("worker messages default on and require a boolean override", () => {
  assert.equal(workerMessagesEnabled(normalizeConfig({ enabled: true })), true);
  assert.equal(normalizeConfig({ enabled: true, execution: {} }).execution?.workerMessages, true);
  assert.equal(
    workerMessagesEnabled(normalizeConfig({ enabled: true, execution: { workerMessages: false } })),
    false,
  );
  assert.equal(normalizeConfig({ enabled: true, execution: { workerMessages: true } }).execution?.workerMessages, true);
  assert.throws(
    () => normalizeConfig({ enabled: true, execution: { workerMessages: "off" } }),
    /execution\.workerMessages must be a boolean/,
  );
});

test("subtask notifications default to quiet and validate the noisy alternative", () => {
  assert.equal(normalizeConfig({ enabled: true }).execution, undefined);
  assert.equal(normalizeConfig({ enabled: true, execution: {} }).execution?.subtaskNotifications, "quiet");
  assert.equal(
    normalizeConfig({ enabled: true, execution: { subtaskNotifications: "noisy" } }).execution?.subtaskNotifications,
    "noisy",
  );
  assert.throws(
    () => normalizeConfig({ enabled: true, execution: { subtaskNotifications: "sometimes" } }),
    /execution\.subtaskNotifications must be quiet or noisy/,
  );
});

test("normalizeConfig supplies defaults for typed reviewer adapters", () => {
  const codex = normalizeConfig({
enabled: true,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "codex" }
    ] },
  });

  assert.deepEqual(resolveReviewers(codex).reviewers[0], {
    id: "codex",
    adapter: "codex-cli",
    command: "codex",
    args: [],
    env: {},
    model: undefined,
    timeoutMs: 600000,
  });
  assert.equal(codex.implementationGuidanceAfterCorrectionAttempts, 1);
  assert.equal(codex.reviewerTimeoutMs, 600000);
  assert.equal(codex.executorTimeoutMs, 1800000);

  const claude = normalizeConfig({
enabled: true,
externalAgents: {
  "claude": {
    adapter: "claude-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "claude" }
    ] },
  });

  assert.deepEqual(resolveReviewers(claude).reviewers[0], {
    id: "claude",
    adapter: "claude-cli",
    command: "claude",
    args: [],
    env: {},
    model: undefined,
    timeoutMs: 600000,
  });
});

test("review capture has a separate positive elapsed budget", () => {
  assert.equal(normalizeConfig({ reviewerTimeoutMs: 750 }).reviewCaptureTimeoutMs, 5000);
  assert.equal(normalizeConfig({ reviewCaptureTimeoutMs: 1250 }).reviewCaptureTimeoutMs, 1250);
  for (const value of [0, -1, 0.5, "5000", null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalizeConfig({ reviewCaptureTimeoutMs: value }), /reviewCaptureTimeoutMs/);
  }
});

test("configured timeouts apply to internal models and unoverridden external roles", () => {
  const config = normalizeConfig({
    enabled: true,
    reviewerTimeoutMs: 900000,
    executorTimeoutMs: 3600000,
    review: {
      activeReviewers: [
        { source: "pi", model: "openai-codex/gpt-5.6-luna" },
        { source: "external", id: "codex" },
      ],
    },
    execution: {
workerResources: { "default": { selection: { source: "external", id: "codex" }, maxConcurrent: 1 } },
    },
    externalAgents: {
      "codex": {
        adapter: "codex-cli",
        review: {},
        execution: {}
      }
    },
  });

  const reviewers = resolveReviewers(config, ["openai-codex/gpt-5.6-luna"]).reviewers;
  assert.equal(reviewers[0]?.timeoutMs, 900000);
  assert.equal(reviewers[1]?.timeoutMs, 900000);
  assert.equal(activeExternalExecutor(config, { source: "external", id: "codex" })?.timeoutMs, 3600000);
});

test("normalizeConfig validates implementation guidance escalation thresholds", () => {
  const configured = normalizeConfig({
enabled: true,
implementationGuidanceAfterCorrectionAttempts: 0,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "codex" }
    ] },
  });
  assert.equal(configured.implementationGuidanceAfterCorrectionAttempts, 0);
  assert.throws(() => normalizeConfig({
enabled: true,
implementationGuidanceAfterCorrectionAttempts: 1.5,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "codex" }
    ] },
  }), /implementationGuidanceAfterCorrectionAttempts/);
});

test("normalizeConfig rejects coercible booleans and invalid retention values", () => {
  assert.throws(() => normalizeConfig({ enabled: "false" }), /enabled must be a boolean/);
  assert.throws(() => normalizeConfig({ retainBundles: "sometimes" }), /retainBundles/);
  assert.throws(() => normalizeConfig({ reviewerTimeoutMs: 0 }), /reviewerTimeoutMs/);
  assert.throws(() => normalizeConfig({ waveArtifactTtlMs: -1 }), /waveArtifactTtlMs/);
  assert.throws(() => normalizeConfig({
externalAgents: {
  "bad": {
    adapter: "codex-cli",
    args: [],
    review: {
      args: ["ok", 1],
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "bad" }
    ] },
  }), /args must be an array of strings/);
});

test("normalizeConfig keeps pi model selection generic", () => {
  const loaded = normalizeConfig({
enabled: true,
review: { activeReviewers: [
      { source: "pi", model: "ollama/glm-5.2", thinkingLevel: "medium" }
    ] },
  });

  assert.deepEqual(resolveReviewers(loaded).reviewers[0], {
    id: internalReviewerId("ollama/glm-5.2"),
    adapter: "pi-model",
    command: "pi",
    args: [],
    model: "ollama/glm-5.2",
    thinkingLevel: "medium",
    timeoutMs: 600000,
  });
});

test("normalizeConfig rejects unsupported internal thinking levels", () => {
  assert.throws(() => normalizeConfig({
    enabled: true,
    review: {
      activeReviewers: [{
        source: "pi",
        model: "openai-codex/gpt-5.6-sol",
        thinkingLevel: "ultra",
      }],
    },
  }), /thinkingLevel must be one of/);
});

test("normalizeConfig supports multiple selected reviewers", () => {
  const loaded = normalizeConfig({
enabled: true,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  },
  "claude": {
    adapter: "claude-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "codex" },
      { source: "external", id: "claude" }
    ] },
  });

  assert.deepEqual(resolveReviewers(loaded).reviewers.map((reviewer) => reviewer.id), ["codex", "claude"]);
});

test("normalizeConfig rejects agent ids that could share an output directory", () => {
  for (const id of ["review/a", "review?a"]) {
    assert.throws(
      () => normalizeConfig({
enabled: true,
externalAgents: {
          [id]: {
            adapter: "codex-cli",
            args: [],
          review: {}}
        },
      }),
      /external agent id may contain only letters, numbers, underscores, periods, and hyphens/,
    );
  }
});

test("normalizeConfig rejects path-reserved agent ids", () => {
  for (const id of [".", ".."]) {
    assert.throws(
      () => normalizeConfig({
enabled: true,
externalAgents: {
          [id]: {
            adapter: "codex-cli",
            args: [],
          review: {}}
        },
      }),
      /external agent id may contain only letters, numbers, underscores, periods, and hyphens/,
    );
  }
});

test("normalizeConfig permits zero enabled reviewers as an explicit review opt-out", () => {
  const config = normalizeConfig({
enabled: true,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
  });

  assert.deepEqual(resolveReviewers(config).reviewers, []);
  assert.equal(automaticReviewEnabled(config), false);
});

test("resolveReviewers resolves only selected agents in explicit selection order", () => {
  const config = normalizeConfig({
enabled: true,
externalAgents: {
  "first": {
    adapter: "codex-cli",
    args: [],
    review: {}
  },
  "second": {
    adapter: "claude-cli",
    args: [],
    review: {}
  },
  "third": {
    adapter: "generic-cli",
    command: "review",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "third" },
      { source: "external", id: "first" }
    ] },
  });

  // Selection order is the stable, explicit run order; unselected catalog
  // agents ("second") never resolve.
  assert.deepEqual(resolveReviewers(config).reviewers.map((reviewer) => reviewer.id), ["third", "first"]);
  assert.equal(automaticReviewEnabled(config), true);
});

test("normalizeConfig preserves internal and external worker resource selections", () => {
  const internal = normalizeConfig({
enabled: true,
execution: {
      workerResources: {
        "pi-primary": {
          selection: { source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "high" }, maxConcurrent: 1
        },
        "codex": {
          selection: { source: "external", id: "codex" }, maxConcurrent: 1
        },
        "fake": {
          selection: { source: "external", id: "fake" }, maxConcurrent: 1
        }
      },
    },
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    command: "codex",
    model: "gpt-5.6-sol",
    args: [],
    execution: {}
  },
  "fake": {
    adapter: "run-as-binary",
    command: "fake-agent",
    args: [],
    execution: {
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  });

  assert.deepEqual(internal.execution?.workerResources, {
    "pi-primary": { selection: { source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "high" }, maxConcurrent: 1 },
    "codex": { selection: { source: "external", id: "codex" }, maxConcurrent: 1 },
    "fake": { selection: { source: "external", id: "fake" }, maxConcurrent: 1 },
  });
});

test("normalizeConfig preserves an ordered executor pool with per-model capacity", () => {
  const config = normalizeConfig({
    enabled: true,
    execution: {
workerResources: {
  "local-primary": {
    selection: { source: "pi", model: "qwen/local", thinkingLevel: "high" },
    maxConcurrent: 1
  },
  "cloud-overflow": {
    selection: { source: "external", id: "deepseek" },
    maxConcurrent: 3
  }
},
      routes: { execute: [{ resourceId: "local-primary" }, { resourceId: "cloud-overflow" }] },
    },
  });

  assert.deepEqual(resolvedExecutorPool(config), [
    {
      entryId: "local-primary",
      selection: { source: "pi", model: "qwen/local", thinkingLevel: "high" },
      maxConcurrent: 1,
    },
    {
      entryId: "cloud-overflow",
      selection: { source: "external", id: "deepseek" },
      maxConcurrent: 3,
    },
  ]);
});

test("research routing excludes generic binary resources until their protocol can enforce the contract", () => {
  const config = normalizeConfig({
    enabled: true,
    externalAgents: {
      "binary": {
        adapter: "run-as-binary",
        command: "binary",
        execution: { protocol: "pi-review-executor-jsonl-v1" }
      }
    },
    execution: {
      workerResources: {
        "binary": {
          selection: { source: "external", id: "binary" },
          maxConcurrent: 1
        }
      },
      routes: { execute: [{ resourceId: "binary" }], research: [{ resourceId: "binary" }] },
    },
  });
  assert.equal(resolvedWorkerRoute(config, "execute").length, 1);
  assert.equal(resolvedWorkerRoute(config, "research").length, 0);
});

test("worker resources have shared capacity and independently ordered, excluding routes", () => {
  const config = normalizeConfig({
    enabled: true,
    externalAgents: {
      deepseek: { adapter: "codex-cli", command: "codex", execution: {} },
      luna: { adapter: "codex-cli", command: "codex", execution: {} },
    },
    execution: {
      workerResources: {
        "qwen": {
          selection: { source: "pi", model: "qwen/local", thinkingLevel: "high" },
          maxConcurrent: 1
        },
        "deepseek": {
          selection: { source: "external", id: "deepseek" },
          maxConcurrent: 3
        },
        "luna": {
          selection: { source: "external", id: "luna" },
          maxConcurrent: 4
        }
      },
      routes: {
        execute: [
          { resourceId: "qwen", thinkingLevel: "max" },
          { resourceId: "deepseek" },
        ],
        research: [
          { resourceId: "luna" },
          { resourceId: "qwen", thinkingLevel: "medium" },
        ],
      },
    },
  });

  assert.deepEqual(resolvedWorkerResources(config).map((entry) => [entry.entryId, entry.maxConcurrent]), [
    ["qwen", 1], ["deepseek", 3], ["luna", 4],
  ]);
  assert.deepEqual(resolvedWorkerRoute(config, "execute").map((entry) => [entry.entryId, entry.selection]), [
    ["qwen", { source: "pi", model: "qwen/local", thinkingLevel: "max" }],
    ["deepseek", { source: "external", id: "deepseek" }],
  ]);
  assert.deepEqual(resolvedWorkerRoute(config, "research").map((entry) => [entry.entryId, entry.selection]), [
    ["luna", { source: "external", id: "luna" }],
    ["qwen", { source: "pi", model: "qwen/local", thinkingLevel: "medium" }],
  ]);
  assert.equal(resolvedWorkerRoute(config, "research").some((entry) => entry.entryId === "deepseek"), false);
});

test("worker routes reject unknown and duplicate resource references", () => {
  const resources = {
    qwen: { selection: { source: "external", id: "qwen" }, maxConcurrent: 1 },
  };
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: { workerResources: resources, routes: { research: [{ resourceId: "missing" }] } },
  }), /unknown worker resource missing/);
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: { workerResources: resources, routes: { research: [{ resourceId: "qwen" }, { resourceId: "qwen" }] } },
  }), /execution\.routes\.research resource id must be unique/);
});

test("normalizeConfig rejects legacy array catalogs instead of converting them", () => {
  const agent = { id: "codex-a", adapter: "codex-cli", command: "codex", review: {}, execution: {} };
  const resource = { resourceId: "kept-name", selection: { source: "external", id: "codex-a" }, maxConcurrent: 1 };
  const keyedAgents = { "codex-a": { adapter: "codex-cli", command: "codex", review: {}, execution: {} } };
  const keyedResources = { "kept-name": { selection: { source: "external", id: "codex-a" }, maxConcurrent: 1 } };
  for (const externalAgents of [[agent], [], [agent, { ...agent, adapter: "claude-cli" }]]) {
    assert.throws(() => normalizeConfig({ enabled: true, externalAgents }), /^Error: externalAgents must be an object$/);
    // A canonical worker catalog cannot rescue a legacy agent array.
    assert.throws(
      () => normalizeConfig({ enabled: true, externalAgents, execution: { workerResources: keyedResources } }),
      /externalAgents must be an object/,
    );
  }
  const generatedEntry = { selection: { source: "pi", model: "qwen/local" }, maxConcurrent: 2 };
  for (const workerResources of [[resource], [], [generatedEntry], [resource, { ...resource, maxConcurrent: 2 }]]) {
    assert.throws(
      () => normalizeConfig({ enabled: true, externalAgents: keyedAgents, execution: { workerResources } }),
      /^Error: execution\.workerResources must be an object$/,
    );
    // Routes naming the legacy entry's resourceId are not resolved through it.
    assert.throws(
      () => normalizeConfig({
        enabled: true,
        externalAgents: keyedAgents,
        execution: { workerResources, routes: { execute: [{ resourceId: "kept-name" }] } },
      }),
      /execution\.workerResources must be an object/,
    );
  }
});

test("keyed catalogs accept previously generated resource keys as ordinary stable identities", () => {
  const piSelection = { source: "pi" as const, model: "qwen/local" };
  const externalSelection = { source: "external" as const, id: "codex-a" };
  const piKey = executorEntryId(piSelection);
  const externalKey = executorEntryId(externalSelection);
  assert.equal(externalKey, "external-codex-a");
  const config = normalizeConfig({
    enabled: true,
    externalAgents: { "codex-a": { adapter: "codex-cli", command: "codex", execution: {} } },
    execution: {
      workerResources: {
        [externalKey]: { selection: externalSelection, maxConcurrent: 1 },
        [piKey]: { selection: piSelection, maxConcurrent: 2 },
      },
      routes: {
        execute: [{ resourceId: piKey, thinkingLevel: "high" }, { resourceId: externalKey }],
        research: [{ resourceId: piKey, thinkingLevel: "low" }],
      },
    },
  });
  assert.deepEqual(Object.keys(config.execution!.workerResources!), [externalKey, piKey]);
  assert.deepEqual(resolvedWorkerRoute(config, "execute").map((entry) => [entry.entryId, entry.selection, entry.maxConcurrent]), [
    [piKey, { ...piSelection, thinkingLevel: "high" }, 2],
    [externalKey, externalSelection, 1],
  ]);
  assert.deepEqual(resolvedWorkerRoute(config, "research").map((entry) => [entry.entryId, entry.selection]), [
    [piKey, { ...piSelection, thinkingLevel: "low" }],
  ]);
  // The normalized catalog is already canonical: a JSON save/load round trip
  // reproduces it exactly without any conversion step.
  assert.deepEqual(normalizeConfig(JSON.parse(JSON.stringify(config))), config);
});

test("keyed catalogs reject duplicate selections and non-object entries", () => {
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: {
      workerResources: {
        "first": { selection: { source: "pi", model: "a/local" }, maxConcurrent: 1 },
        "second": { selection: { source: "pi", model: "a/local" }, maxConcurrent: 2 },
      },
    },
  }), /duplicate worker resource selection/);
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: { workerResources: { broken: [{ selection: { source: "pi", model: "a/local" }, maxConcurrent: 1 }] } },
  }), /execution\.workerResources\.broken must be an object/);
  assert.throws(() => normalizeConfig({
    enabled: true,
    externalAgents: { broken: [{ adapter: "codex-cli", command: "codex", review: {} }] },
  }), /external agent must be an object/);
});

test("missing or empty routes resolve to no models without catalog fallback", () => {
  const withCatalog = {
    enabled: true,
    externalAgents: { "codex-a": { adapter: "codex-cli" as const, command: "codex", execution: {} } },
    execution: {
      workerResources: {
        "a": { selection: { source: "external", id: "codex-a" }, maxConcurrent: 1 },
        "b": { selection: { source: "pi", model: "qwen/local" }, maxConcurrent: 2 },
      },
    },
  };
  const noRoutes = normalizeConfig(withCatalog);
  assert.deepEqual(resolvedWorkerRoute(noRoutes, "execute"), []);
  assert.deepEqual(resolvedWorkerRoute(noRoutes, "research"), []);
  assert.deepEqual(resolvedExecutorPool(noRoutes), []);
  const emptyRoutes = normalizeConfig({
    ...withCatalog,
    execution: { ...withCatalog.execution!, routes: { execute: [], research: [] } },
  });
  assert.deepEqual(resolvedWorkerRoute(emptyRoutes, "execute"), []);
  assert.deepEqual(resolvedExecutorPool(emptyRoutes), []);
});

test("prototype-sensitive catalog keys remain data, not property names", () => {
  const raw = JSON.parse(`{
    "enabled": true,
    "externalAgents": {
      "constructor": { "adapter": "codex-cli", "command": "codex", "review": {} },
      "__proto__": { "adapter": "claude-cli", "command": "claude", "review": {} }
    },
    "execution": {
      "workerResources": {
        "constructor": { "selection": { "source": "pi", "model": "qwen/local" }, "maxConcurrent": 1 }
      },
      "routes": { "execute": [{ "resourceId": "constructor" }], "research": [] }
    }
  }`);
  const config = normalizeConfig(raw);
  assert.deepEqual(Object.keys(config.externalAgents!).sort(), ["__proto__", "constructor"]);
  assert.equal(resolvedExternalAgent(config, "constructor")!.adapter, "codex-cli");
  assert.equal(resolvedExternalAgent(config, "__proto__")!.adapter, "claude-cli");
  assert.equal(Object.getPrototypeOf(config.externalAgents!), Object.prototype);
  const route = resolvedWorkerRoute(config, "execute");
  assert.deepEqual(route.map((entry) => entry.entryId), ["constructor"]);
});

test("normalizeConfig rejects invalid or duplicate executor pool entries", () => {
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: {
workerResources: {
  "bad-capacity": {
    selection: { source: "external", id: "deepseek" },
    maxConcurrent: 129
  }
},
    },
  }), /maxConcurrent/);
  assert.throws(() => normalizeConfig({
    enabled: true,
    execution: {
workerResources: {
  "first": {
    selection: { source: "external", id: "deepseek" }, maxConcurrent: 1
  },
  "second": {
    selection: { source: "external", id: "deepseek" }, maxConcurrent: 2
  }
},
    },
  }), /duplicate worker resource selection: external:deepseek/);
});

test("resolveReviewers reports stale and duplicate enabled ids without rejecting config loading", () => {
  const config = normalizeConfig({
enabled: true,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "codex" },
      { source: "external", id: "missing" },
      { source: "external", id: "codex" }
    ] },
  });
  const resolution = resolveReviewers(config);

  assert.deepEqual(resolution.unknownIds, ["external:missing"]);
  assert.deepEqual(resolution.duplicateEnabledIds, ["external:codex"]);
  // Stale or duplicated selections no longer disable the whole gate: the
  // resolvable subset still runs and the unresolved selections produce
  // explicit bounded outcomes at run time.
  assert.equal(automaticReviewEnabled(config), true);
  // Materialization (used for command paths and persistence digests) stays
  // consistent with window-freeze semantics.
  const materialized = materializeReviewConfig(config, []);
  assert.equal(materialized.enabled, true);
  // The frozen selection keeps the explicit (duplicated) resolvable
  // selections; the duplicate is reported, not silently dropped.
  assert.deepEqual(resolveReviewers(materialized).reviewers.map((reviewer) => reviewer.id), ["codex", "codex"]);
  assert.deepEqual(duplicateReviewerSelectionsFor(materialized), ["external:codex"]);
  const onlyStale = normalizeConfig({
enabled: true,
externalAgents: {
  "codex": {
    adapter: "codex-cli",
    args: [],
    review: {}
  }
},
review: { activeReviewers: [
      { source: "external", id: "missing" }
    ] },
  });
  assert.equal(materializeReviewConfig(onlyStale, []).enabled, false);
});

test("reviewerConfigFingerprint distinguishes same-id replacements without exposing raw configuration", () => {
  const secret = "top-secret-value-123";
  const baseRaw = {
enabled: true,
externalAgents: {
  "one": {
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", "review-script-marker"],
      env: { REVIEW_GATE_TEST_SECRET: secret },
      timeoutMs: 15000,
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "one" }
    ] },
  };
  const original = resolveReviewers(normalizeConfig(baseRaw)).reviewers[0]!;
  const fingerprint = reviewerConfigFingerprint(original);

  // Hash-only identity: a 64-character hex digest that never contains raw
  // configuration values (command, args, env).
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(fingerprint, new RegExp(secret));
  assert.doesNotMatch(fingerprint, /review-script-marker/);

  // Deterministic for the same effective configuration, including key order.
  assert.equal(reviewerConfigFingerprint(resolveReviewers(normalizeConfig(baseRaw)).reviewers[0]!), fingerprint);
  const reordered: DeciderConfig = {
    timeoutMs: original.timeoutMs!,
    env: { ...original.env! },
    args: [...original.args!],
    command: original.command!,
    adapter: "generic-cli",
    id: "one",
  };
  assert.equal(reviewerConfigFingerprint(reordered), fingerprint);

  // Every same-id replacement that changes the effective configuration is
  // distinguishable after reload.
  const varied = resolveReviewers(normalizeConfig({
...baseRaw,
externalAgents: {
      one: {
        ...baseRaw.externalAgents!.one,
        command: "/usr/bin/env",
        review: {
          args: ["other-script"],
          env: { OTHER: "value" },
          timeoutMs: 20000,
        },
      },
    },
  })).reviewers[0]!;
  assert.notEqual(reviewerConfigFingerprint(varied), fingerprint);

  // Model and thinking level participate where applicable.
  const modelA = resolveReviewers(normalizeConfig({
enabled: true,
externalAgents: {
  "m": {
    adapter: "codex-cli" as const,
    args: [],
    review: {
      model: "model-a",
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "m" }
    ] },
  })).reviewers[0]!;
  const modelB = resolveReviewers(normalizeConfig({
enabled: true,
externalAgents: {
  "m": {
    adapter: "codex-cli" as const,
    args: [],
    review: {
      model: "model-b",
    }
  }
},
review: { activeReviewers: [
      { source: "external", id: "m" }
    ] },
  })).reviewers[0]!;
  assert.notEqual(reviewerConfigFingerprint(modelA), reviewerConfigFingerprint(modelB));
  const thinkingA = resolveReviewers(normalizeConfig({
enabled: true,
review: { activeReviewers: [
      { source: "pi", model: "m1", thinkingLevel: "low" }
    ] },
  })).reviewers[0]!;
  const thinkingB = resolveReviewers(normalizeConfig({
enabled: true,
review: { activeReviewers: [
      { source: "pi", model: "m1", thinkingLevel: "high" }
    ] },
  })).reviewers[0]!;
  assert.notEqual(reviewerConfigFingerprint(thinkingA), reviewerConfigFingerprint(thinkingB));
});

test("reviewerConfigFingerprint matches literal golden digests for supported reviewer shapes", () => {
  // Golden vectors pin the exact canonical-JSON byte contract feeding the
  // fingerprint: sorted keys, ordered arrays, and undefined optional fields
  // omitted before serialization. Each digest is the sha256 of a hand-written
  // literal canonical form, not serializer output.
  const fullGenericCli: DeciderConfig = {
    id: "one",
    adapter: "generic-cli",
    command: "/usr/bin/review",
    args: ["-e", "review.js"],
    env: { REVIEW_MODE: "strict" },
    timeoutMs: 15000,
  };
  // Canonical form: {"adapter":"generic-cli","args":["-e","review.js"],"command":"/usr/bin/review","env":{"REVIEW_MODE":"strict"},"id":"one","timeoutMs":15000}
  assert.equal(
    reviewerConfigFingerprint(fullGenericCli),
    "ea6c6a05750fb1dd7571491bc48563a87893fffb9bcc7f36bc004256fdb4545c",
  );

  // Optional fields left undefined are omitted from the canonical form.
  const codexMinimal: DeciderConfig = {
    id: "two",
    adapter: "codex-cli",
    model: "gpt-reviewer",
    args: undefined,
    env: undefined,
    timeoutMs: undefined,
  };
  // Canonical form: {"adapter":"codex-cli","id":"two","model":"gpt-reviewer"}
  assert.equal(
    reviewerConfigFingerprint(codexMinimal),
    "87fce3ee2077f0de52d588b4003afca289ca8fcbe8f0d932f572e160cbb2dc46",
  );

  const piThinking: DeciderConfig = {
    id: "pi-1",
    adapter: "pi-model",
    model: "m1",
    thinkingLevel: "low",
  };
  // Canonical form: {"adapter":"pi-model","id":"pi-1","model":"m1","thinkingLevel":"low"}
  assert.equal(
    reviewerConfigFingerprint(piThinking),
    "55090b7848a000ddb33077043b389f784c62c9b882489420b1f7dd2d42978193",
  );
});

test("executorAgentFingerprint covers the fully merged invocation with canonical hash-only encoding", () => {
  const secret = "top-secret-env-value";
  const baseRaw = {
    enabled: true,
    externalAgents: {
      "exec-a": {
        adapter: "run-as-binary" as const,
        command: "/usr/bin/agent",
        args: ["--base"],
        env: { INHERITED: "one", SHARED: "base" },
        model: "base-model",
        execution: {
          protocol: "pi-review-executor-jsonl-v1" as const,
          args: ["--role"],
          env: { SHARED: "role", EXTRA: secret },
          model: "role-model",
        }
      }
    },
  };
  const selection = { source: "external" as const, id: "exec-a" };
  const fingerprint = executorAgentFingerprint(normalizeConfig(baseRaw), selection);

  // Hash-only identity: a full SHA-256 hex digest that never contains raw
  // configuration values (command, args, env, model).
  assert.match(fingerprint, /^external:[0-9a-f]{64}$/);
  assert.doesNotMatch(fingerprint, new RegExp(secret));
  assert.doesNotMatch(fingerprint, /INHERITED|SHARED|--base|--role|base-model|role-model/);

  // Deterministic for the same effective configuration, including env key order.
  const reloaded = normalizeConfig(JSON.parse(JSON.stringify(baseRaw)));
  assert.equal(executorAgentFingerprint(reloaded, selection), fingerprint);
  const reorderedEnv = normalizeConfig({
    ...baseRaw,
    externalAgents: {
      "exec-a": {
        ...baseRaw.externalAgents!["exec-a"],
        env: { SHARED: "base", INHERITED: "one" },
        execution: {
          protocol: "pi-review-executor-jsonl-v1" as const,
          args: ["--role"],
          env: { EXTRA: secret, SHARED: "role" },
          model: "role-model",
        },
      },
    },
  });
  assert.equal(executorAgentFingerprint(reorderedEnv, selection), fingerprint);

  // Inherited (agent-level) args participate even when role args are present.
  const inheritedArgsChanged = normalizeConfig({
    ...baseRaw,
    externalAgents: { "exec-a": { ...baseRaw.externalAgents!["exec-a"], args: ["--other"] } },
  });
  assert.notEqual(executorAgentFingerprint(inheritedArgsChanged, selection), fingerprint);

  // Inherited (agent-level) env participates even when role env is present.
  const inheritedEnvChanged = normalizeConfig({
    ...baseRaw,
    externalAgents: { "exec-a": { ...baseRaw.externalAgents!["exec-a"], env: { INHERITED: "two", SHARED: "base" } } },
  });
  assert.notEqual(executorAgentFingerprint(inheritedEnvChanged, selection), fingerprint);

  // A base value that the role overrides is not part of the effective
  // invocation: changing it must not change the fingerprint.
  const shadowedBaseEnv = normalizeConfig({
    ...baseRaw,
    externalAgents: { "exec-a": { ...baseRaw.externalAgents!["exec-a"], env: { INHERITED: "one", SHARED: "replaced-anyway" } } },
  });
  assert.equal(executorAgentFingerprint(shadowedBaseEnv, selection), fingerprint);
  const shadowedBaseModel = normalizeConfig({
    ...baseRaw,
    externalAgents: { "exec-a": { ...baseRaw.externalAgents!["exec-a"], model: "other-base-model" } },
  });
  assert.equal(executorAgentFingerprint(shadowedBaseModel, selection), fingerprint);

  // Delimiter-bearing values cannot collide across command/args boundaries:
  // command "a|b" with no args must differ from command "a" with arg "b".
  const collisionCommand = normalizeConfig({
    enabled: true,
    externalAgents: {
      "x": {
        adapter: "run-as-binary" as const,
        command: "a|b",
        execution: { protocol: "pi-review-executor-jsonl-v1" as const }
      }
    },
  });
  const collisionArgs = normalizeConfig({
    enabled: true,
    externalAgents: {
      "x": {
        adapter: "run-as-binary" as const,
        command: "a",
        args: ["b"],
        execution: { protocol: "pi-review-executor-jsonl-v1" as const }
      }
    },
  });
  assert.notEqual(
    executorAgentFingerprint(collisionCommand, { source: "external", id: "x" }),
    executorAgentFingerprint(collisionArgs, { source: "external", id: "x" }),
  );

  // Delimiter-bearing env keys/values cannot collide either.
  const collisionEnvKey = normalizeConfig({
    enabled: true,
    externalAgents: {
      "x": {
        adapter: "run-as-binary" as const,
        command: "bin",
        env: { "a=b": "c" },
        execution: { protocol: "pi-review-executor-jsonl-v1" as const }
      }
    },
  });
  const collisionEnvValue = normalizeConfig({
    enabled: true,
    externalAgents: {
      "x": {
        adapter: "run-as-binary" as const,
        command: "bin",
        env: { a: "b=c" },
        execution: { protocol: "pi-review-executor-jsonl-v1" as const }
      }
    },
  });
  assert.notEqual(
    executorAgentFingerprint(collisionEnvKey, { source: "external", id: "x" }),
    executorAgentFingerprint(collisionEnvValue, { source: "external", id: "x" }),
  );

  // Pi selections keep their existing selection-key semantics, and a missing
  // catalog entry stays explicitly unresolvable.
  assert.equal(executorAgentFingerprint(normalizeConfig(baseRaw), { source: "pi", model: "m1" }), "pi:m1");
  assert.equal(executorAgentFingerprint(normalizeConfig(baseRaw), { source: "external", id: "nope" }), "external:missing:nope");
});

test("shared external agents resolve independently for review and execution", () => {
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [{ source: "external", id: "codex" }] },
    externalAgents: {
      "codex": {
        adapter: "codex-cli",
        command: "codex",
        model: "base-model",
        review: { model: "review-model", timeoutMs: 300000, args: ["--review"] },
        execution: { model: "execution-model", timeoutMs: 1800000, args: ["--execute"] }
      }
    },
    execution: {
workerResources: { "default": { selection: { source: "external", id: "codex" }, maxConcurrent: 1 } },
    },
  });

  assert.deepEqual(resolveReviewers(config).reviewers[0], {
    id: "codex",
    adapter: "codex-cli",
    command: "codex",
    args: ["--review"],
    env: {},
    model: "review-model",
    timeoutMs: 300000,
  });
  assert.deepEqual(activeExternalExecutor(config, { source: "external", id: "codex" }), {
    id: "codex",
    adapter: "codex-cli",
    command: "codex",
    args: ["--execute"],
    env: {},
    model: "execution-model",
    timeoutMs: 1800000,
  });
});

test("scoped pi models resolve as reviewers only when currently available", () => {
  const config = normalizeConfig({
    enabled: true,
    review: {
      activeReviewers: [{ source: "pi", model: "openai-codex/gpt-5.6-sol", thinkingLevel: "max" }],
    },
  });

  // Live resolution checks the current scoped model list.
  const unavailable = resolveReviewers(config, []);
  assert.equal(unavailable.reviewers.length, 0);
  assert.deepEqual(unavailable.unknownIds, ["pi:openai-codex/gpt-5.6-sol"]);
  assert.equal(automaticReviewEnabled(config, []), false);
  const resolved = resolveReviewers(config, ["openai-codex/gpt-5.6-sol"]);
  assert.equal(resolved.unknownIds.length, 0);
  assert.equal(resolved.reviewers[0]?.adapter, "pi-model");
  assert.equal("model" in resolved.reviewers[0]! ? resolved.reviewers[0].model : undefined, "openai-codex/gpt-5.6-sol");
  assert.equal("thinkingLevel" in resolved.reviewers[0]! ? resolved.reviewers[0].thinkingLevel : undefined, "max");
  assert.equal(automaticReviewEnabled(config, ["openai-codex/gpt-5.6-sol"]), true);

  // Frozen/self-contained resolution never consults the live model list, so a
  // frozen window keeps its exact pi reviewer identity.
  const frozen = resolveReviewers(config);
  assert.equal(frozen.unknownIds.length, 0);
  assert.equal("model" in frozen.reviewers[0]! ? frozen.reviewers[0].model : undefined, "openai-codex/gpt-5.6-sol");
});

test("normalizeConfig accepts execution.maxWorkers 1..128", () => {
  for (const w of [1, 2, 4, 8, 12, 16, 64, 128]) {
    const config = normalizeConfig({
      enabled: true,
      execution: { maxWorkers: w },
    });
    assert.equal(config.execution?.maxWorkers, w);
  }
});

test("normalizeConfig rejects invalid execution.maxWorkers", () => {
  assert.throws(() => normalizeConfig({ enabled: true, execution: { maxWorkers: 0 } }), /maxWorkers must be between 1 and 128/);
  assert.throws(() => normalizeConfig({ enabled: true, execution: { maxWorkers: 129 } }), /maxWorkers must be between 1 and 128/);
  assert.throws(() => normalizeConfig({ enabled: true, execution: { maxWorkers: 2.5 } }), /maxWorkers must be an integer/);
  assert.throws(() => normalizeConfig({ enabled: true, execution: { maxWorkers: "2" } }), /maxWorkers must be an integer/);
});

test("normalizeConfig omits execution.maxWorkers when not provided", () => {
  const config = normalizeConfig({ enabled: true, execution: {} });
  assert.equal(config.execution?.maxWorkers, undefined);
});
