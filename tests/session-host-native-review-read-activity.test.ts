/**
 * #754: the independent status activity gate at a matched sealed Stop. A
 * non-read-only status activity (Claude `Bash`, Codex `command`) that carries
 * the provider's own turn and tool ids is withheld from qualifying only when
 * the exact matched Stop proved that identity a read-only invocation; every
 * missing, mismatched, duplicate, or unproven case stays qualifying.
 *
 * The writer census runs exactly when a Stop's activity qualifies, so its call
 * count is this file's observable for the independent gate. Each test runs the
 * real coordinator and the repository's fake CLI reviewer in its own temporary
 * root, removed afterwards with its owned checkpoint records.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";

import type { ExternalAgentConfig, ReviewGateConfig } from "../src/config";
import type { EvidenceEvent } from "../src/evidence";
import {
  createNativeReviewCoordinator,
  type NativeReviewBackgroundState,
  type NativeReviewCoordinator,
  type NativeReviewToolObservation,
} from "../src/session-host/native-review-coordinator";
import type { NativeReviewRequest, NativeReviewVerdict } from "../src/session-host/native-review-hook-protocol";
import { agentCatalog } from "./helpers";

type Fragment = Omit<EvidenceEvent, "sequence" | "exchangeSequence">;
type Backend = "claude" | "codex";

const ownedRoots: string[] = [];

afterEach(async () => {
  // Only roots this file created are removed; nothing pre-existing is touched.
  for (const root of ownedRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function fakeReviewer(callsFile: string): ExternalAgentConfig {
  const script = [
    "const fs = require('fs');",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    `  fs.appendFileSync(${JSON.stringify(callsFile)}, 'call\\n');`,
    "  process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'looks fine', findings: [] }));",
    "});",
  ].join("");
  return { id: "fake", adapter: "generic-cli", command: process.execPath, args: [], review: { args: ["-e", script], timeoutMs: 20_000 } };
}

interface Harness {
  readonly coordinator: NativeReviewCoordinator;
  readonly workspace: string;
  census: number;
  background: NativeReviewBackgroundState;
  calls(): Promise<number>;
  send(request: NativeReviewRequest, turnId: string): Promise<NativeReviewVerdict>;
}

async function createHarness(backend: Backend): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "prg-native-read-activity-"));
  ownedRoots.push(root);
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const callsFile = join(root, "calls");
  await mkdir(workspace);
  await mkdir(agentDir);
  await writeFile(join(workspace, "index.ts"), "before\n", "utf8");
  const config: ReviewGateConfig = {
    enabled: true,
    operatingMode: "orchestrate",
    modeCycleShortcut: "alt+m",
    reviewerTimeoutMs: 20_000,
    executorTimeoutMs: 60_000,
    maxCorrectionCycles: 3,
    implementationGuidanceAfterCorrectionAttempts: 1,
    maxPatchBytes: 200_000,
    maxFileBytes: 1_048_576,
    maxSnapshotBytes: 52_428_800,
    retainBundles: "never",
    externalAgents: agentCatalog(fakeReviewer(callsFile)),
    review: { primaryReviewers: [{ source: "external", id: "fake" }], primaryClaudeCodeEnabled: true, primaryCodexEnabled: true },
  };
  const harness: Harness = {
    workspace,
    census: 0,
    background: { state: "idle" },
    coordinator: createNativeReviewCoordinator({
      backend,
      workspace,
      checkpointAgentDir: agentDir,
      readConfig: () => config,
      backgroundState: async () => {
        harness.census += 1;
        return harness.background;
      },
    }),
    async calls() {
      try {
        return (await readFile(callsFile, "utf8")).split("\n").filter((line) => line.length > 0).length;
      } catch {
        return 0;
      }
    },
    send(request, turnId) {
      const cut = { ...request, backend, ...(backend === "claude" ? { promptId: turnId } : { turnId }) };
      return harness.coordinator.onReviewRequest(cut, new AbortController().signal, true);
    },
  };
  return harness;
}

const ups = (sessionId: string, prompt = "inspect and fix upload()"): NativeReviewRequest =>
  ({ backend: "claude", event: "UserPromptSubmit", sessionId, prompt });
const stop = (sessionId: string, stopHookActive = false): NativeReviewRequest =>
  ({ backend: "claude", event: "Stop", sessionId, lastAssistantMessage: "Done.", ...(stopHookActive ? { stopHookActive } : {}) });

function edge(phase: Fragment["phase"], toolName: string, summary: string, paths: string[]): Fragment {
  return { phase, toolName, summary, candidatePaths: paths, riskSignals: [] };
}

/** A proven read: only the shared evaluator's normalized decision; no marker on the wire. */
function readObservation(sessionId: string, turnId: string, toolId: string, toolName: string): NativeReviewToolObservation {
  return {
    sessionId, turnId, toolId, readOnly: true,
    call: edge("tool_call", toolName, `${toolId} call`, []),
    result: edge("tool_result", toolName, `${toolId} result`, []),
  };
}

function writeObservation(sessionId: string, turnId: string, toolId: string): NativeReviewToolObservation {
  return {
    sessionId, turnId, toolId, readOnly: false,
    call: edge("tool_call", "Write", `${toolId} call`, ["index.ts"]),
    result: edge("tool_result", "Write", `${toolId} result`, []),
  };
}

function lane(harness: Harness, backend: Backend, id: string) {
  // The status lane's own category for a shell invocation is never read-only by name.
  const shell = backend === "claude" ? "Bash" : "command";
  return {
    /** Status activity and its exact observation, same ids on both lanes. */
    read(turnId: string, toolId: string, ids: { turnId?: string; toolId?: string } | null = { turnId, toolId }) {
      harness.coordinator.noteToolActivity(id, { toolName: shell, readOnly: false, ...(ids ?? {}) });
      harness.coordinator.noteToolObservation(readObservation(id, turnId, toolId, backend === "codex" ? "bash" : shell));
    },
    async write(turnId: string, toolId: string, content: string) {
      harness.coordinator.noteToolObservation(writeObservation(id, turnId, toolId));
      harness.coordinator.noteToolActivity(id, { toolName: backend === "claude" ? "Write" : "file-change", readOnly: false, turnId, toolId });
      await writeFile(join(harness.workspace, "index.ts"), content, "utf8");
    },
  };
}

/** Arm, write, and pass one review, leaving the observation response open. */
async function passFirstReview(harness: Harness, backend: Backend, id: string): Promise<ReturnType<typeof lane>> {
  const tools = lane(harness, backend, id);
  assert.deepEqual(await harness.send(ups(id), "turn-1"), { action: "allow" });
  await tools.write("turn-1", "tool-write-1", "after\n");
  const verdict = await harness.send(stop(id), "turn-1");
  assert.equal(verdict.action, "block", verdict.userMessage);
  assert.match(verdict.userMessage ?? "", /passed/);
  assert.equal(harness.census, 1);
  assert.equal(await harness.calls(), 1);
  return tools;
}

for (const backend of ["claude", "codex"] as const) {
  test(`#754 ${backend}: post-pass exact identified reads do not independently trigger, and leave no stale watermark`, async () => {
    const id = `post-pass-${backend}`;
    const harness = await createHarness(backend);
    try {
      const tools = await passFirstReview(harness, backend, id);
      tools.read("turn-1", "tool-read-1");
      tools.read("turn-1", "tool-read-2");
      assert.equal((await harness.send(stop(id, true), "turn-1")).action, "allow");
      assert.equal(harness.census, 1, "proven reads never reached the writer census");
      assert.equal(await harness.calls(), 1, "no reviewer ran");
      // A later same-window Stop that cannot re-prove them: a late capture gap
      // on this sealed turn withholds every proof, and arming does not resample
      // the watermark here. Reads left above the mark would qualify now.
      harness.coordinator.noteToolObservationGap(id, "turn-1");
      assert.equal((await harness.send(stop(id, true), "turn-1")).action, "allow");
      assert.equal(harness.census, 1, "a suppressed read left no stale watermark");
    } finally {
      await harness.coordinator.dispose();
    }
  });
}

test("#754: a proven read spent at its Stop stays spent at a later same-window Stop that cannot re-prove it", async () => {
  const id = "stale-watermark-first-window";
  const harness = await createHarness("claude");
  try {
    const tools = lane(harness, "claude", id);
    assert.deepEqual(await harness.send(ups(id), "turn-1"), { action: "allow" });
    tools.read("turn-1", "tool-read-1");
    // An unreported workspace change keeps this first window open: a changed but
    // non-qualifying turn settles as `no_new_tool_activity` (an unchanged one
    // would settle as `no_initial_changes` and retire the window).
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    assert.equal((await harness.send(stop(id), "turn-1")).action, "allow");
    assert.equal(harness.census, 0, "the proven read did not qualify");
    // A late capture gap withholds every proof at the next matching Stop; a read
    // left above the watermark would now qualify and reach the census.
    harness.coordinator.noteToolObservationGap(id, "turn-1");
    assert.equal((await harness.send(stop(id), "turn-1")).action, "allow");
    assert.equal(harness.census, 0, "the spent read left no stale watermark");
    // Control: the same retained window still qualifies on real later work.
    harness.coordinator.noteToolActivity(id, { toolName: "Write", readOnly: false });
    await harness.send(stop(id), "turn-1");
    assert.equal(harness.census, 1, "the window was still armed, so the step above could fail");
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: a managed inspection's incomplete result does not poison a post-pass exact Bash read", async () => {
  const id = "post-pass-managed-inspect";
  const harness = await createHarness("claude");
  try {
    const tools = await passFirstReview(harness, "claude", id);
    // Own-server inspection: read-only on the status lane (classifier), with a
    // deliberately incomplete result on the observation lane.
    harness.coordinator.noteToolActivity(id, { toolName: "mcp__host__SubtasksInspect", readOnly: true, turnId: "turn-1", toolId: "tool-inspect" });
    harness.coordinator.noteToolObservation({
      sessionId: id, turnId: "turn-1", toolId: "tool-inspect", readOnly: true, incomplete: true,
      call: edge("tool_call", "mcp__host__SubtasksInspect", "inspect call", []),
    });
    tools.read("turn-1", "tool-read-1");
    assert.equal((await harness.send(stop(id, true), "turn-1")).action, "allow");
    assert.equal(harness.census, 1, "the exact Bash read stayed proven");
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: an incomplete non-read-only-by-name invocation stays qualifying beside a proven read", async () => {
  const id = "post-pass-incomplete-bash";
  const harness = await createHarness("claude");
  try {
    const tools = await passFirstReview(harness, "claude", id);
    tools.read("turn-1", "tool-read-1");
    harness.coordinator.noteToolActivity(id, { toolName: "Bash", readOnly: false, turnId: "turn-1", toolId: "tool-interrupted" });
    harness.coordinator.noteToolObservation({
      sessionId: id, turnId: "turn-1", toolId: "tool-interrupted", readOnly: true, incomplete: true,
      call: edge("tool_call", "Bash", "interrupted call", []),
    });
    await harness.send(stop(id, true), "turn-1");
    assert.equal(harness.census, 2, "an unproven activity is never suppressed");
  } finally {
    await harness.coordinator.dispose();
  }
});

/** One extension-tool invocation: status kind and the observation's own tool name, same ids. */
function extensionRead(harness: Harness, id: string, statusName: string, observedName: string, toolId: string): void {
  harness.coordinator.noteToolActivity(id, { toolName: statusName, readOnly: false, turnId: "turn-1", toolId });
  harness.coordinator.noteToolObservation(readObservation(id, "turn-1", toolId, observedName));
}

test("#754 codex: an owned SubtasksInspect mcp-tool read does not independently trigger", async () => {
  const id = "codex-owned-inspect";
  const harness = await createHarness("codex");
  try {
    await passFirstReview(harness, "codex", id);
    extensionRead(harness, id, "mcp-tool", "SubtasksInspect", "item-inspect");
    assert.equal((await harness.send(stop(id, true), "turn-1")).action, "allow");
    assert.equal(harness.census, 1);
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: extension tools (except the owned Codex SubtasksInspect) and renamed Claude tools never rest on a same-ID read proof", async () => {
  const cases: [string, Backend, string, string][] = [
    ["codex foreign mcp-tool", "codex", "mcp-tool", "list_files"],
    ["codex mismatched category", "codex", "file-change", "bash"],
    ["codex mismatched command", "codex", "command", "SubtasksInspect"],
    ["codex dynamic-tool", "codex", "dynamic-tool", "SubtasksInspect"],
    ["claude mcp tool", "claude", "mcp__other__SubtasksInspect", "mcp__other__SubtasksInspect"],
    ["claude renamed tool", "claude", "Write", "Bash"],
  ];
  for (const [label, backend, statusName, observedName] of cases) {
    const id = `extension-${label.replace(/ /g, "-")}`;
    const harness = await createHarness(backend);
    try {
      await passFirstReview(harness, backend, id);
      extensionRead(harness, id, statusName, observedName, "tool-extension");
      await harness.send(stop(id, true), "turn-1");
      assert.equal(harness.census, 2, `${label}: the status activity still qualifies`);
    } finally {
      await harness.coordinator.dispose();
    }
  }
});

test("#754: a post-pass mixed read and write still qualifies", async () => {
  const id = "post-pass-mixed";
  const harness = await createHarness("claude");
  try {
    const tools = await passFirstReview(harness, "claude", id);
    tools.read("turn-1", "tool-read-1");
    await tools.write("turn-1", "tool-write-2", "changed again\n");
    tools.read("turn-1", "tool-read-2");
    await harness.send(stop(id, true), "turn-1");
    assert.equal(harness.census, 2, "the write keeps the independent trigger");
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: missing, mismatched, and duplicate status identities stay qualifying", async () => {
  const cases: [string, (tools: ReturnType<typeof lane>) => void][] = [
    ["missing ids", (tools) => tools.read("turn-1", "tool-read-1", null)],
    ["missing tool id", (tools) => tools.read("turn-1", "tool-read-1", { turnId: "turn-1" })],
    ["mismatched turn", (tools) => tools.read("turn-1", "tool-read-1", { turnId: "turn-other", toolId: "tool-read-1" })],
    ["mismatched tool", (tools) => tools.read("turn-1", "tool-read-1", { turnId: "turn-1", toolId: "tool-other" })],
    ["duplicate identity", (tools) => {
      tools.read("turn-1", "tool-read-1");
      tools.read("turn-1", "tool-read-1");
    }],
  ];
  for (const [label, act] of cases) {
    const id = `conservative-${label.replace(/ /g, "-")}`;
    const harness = await createHarness("claude");
    try {
      const tools = await passFirstReview(harness, "claude", id);
      act(tools);
      await harness.send(stop(id, true), "turn-1");
      assert.equal(harness.census, 2, `${label}: the status activity still qualifies`);
    } finally {
      await harness.coordinator.dispose();
    }
  }
});

test("#754: an identified read with no observation (activity from status alone) stays qualifying", async () => {
  const id = "status-only";
  const harness = await createHarness("claude");
  try {
    await passFirstReview(harness, "claude", id);
    harness.coordinator.noteToolActivity(id, { toolName: "Bash", readOnly: false, turnId: "turn-1", toolId: "tool-unseen" });
    await harness.send(stop(id, true), "turn-1");
    assert.equal(harness.census, 2);
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: an observation alone never creates activity", async () => {
  const id = "evidence-only";
  const harness = await createHarness("claude");
  try {
    await passFirstReview(harness, "claude", id);
    harness.coordinator.noteToolObservation(writeObservation(id, "turn-1", "tool-write-unreported"));
    await harness.send(stop(id, true), "turn-1");
    assert.equal(harness.census, 1, "no status activity, no independent trigger");
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: earlier unspent qualifying activity is not spent by a later proven read", async () => {
  const id = "earlier-unspent";
  const harness = await createHarness("claude");
  try {
    const tools = await passFirstReview(harness, "claude", id);
    // A deferred settlement records no verdict: this write stays unspent.
    harness.background = { state: "running", count: 1 };
    await tools.write("turn-1", "tool-write-2", "changed again\n");
    const deferred = await harness.send(stop(id, true), "turn-1");
    assert.match(deferred.userMessage ?? "", /deferred/);
    assert.equal(harness.census, 2);
    harness.background = { state: "idle" };
    // A fresh open interval, so this read really is proved at its own Stop.
    assert.deepEqual(await harness.send(ups(id, "check it"), "turn-2"), { action: "allow" });
    tools.read("turn-2", "tool-read-1");
    await harness.send(stop(id), "turn-2");
    assert.equal(harness.census, 3, "the earlier write still qualifies after the proven read");
  } finally {
    await harness.coordinator.dispose();
  }
});

test("#754: an unscoped (context-only) Stop lends no proof", async () => {
  const id = "unscoped";
  const harness = await createHarness("claude");
  try {
    const plain = (request: NativeReviewRequest) => harness.coordinator.onReviewRequest(request, new AbortController().signal);
    assert.deepEqual(await plain(ups(id)), { action: "allow" });
    harness.coordinator.noteToolActivity(id, { toolName: "Bash", readOnly: false, turnId: "turn-1", toolId: "tool-read-1" });
    harness.coordinator.noteToolObservation(readObservation(id, "turn-1", "tool-read-1", "Bash"));
    await plain(stop(id));
    assert.equal(harness.census, 1, "without a proved capture scope the name gate is unchanged");
  } finally {
    await harness.coordinator.dispose();
  }
});
