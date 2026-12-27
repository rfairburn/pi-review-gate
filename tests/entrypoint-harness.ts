// Shared setup and fixtures extracted from the former tests/index.test.ts
// extension-entrypoint suites. Importing suites inherit the environment
// save/reset hooks below (registered per importing suite, matching the
// previous single-file behavior) and share fixtures rather than duplicating
// the runtime wiring.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { activate } from "../src/index";
import { hasContent } from "./helpers/written-file";

export const executionToolNames = [
  "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue",
  "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels",
];
export const backgroundShellToolNames = ["ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"];
export const webToolNames = [
  "WebSearch", "WebFetch", "BrowserExtract",
  "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
  "BrowserScroll", "BrowserHover", "BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress",
  "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard",
  "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
];

let previousConfig: string | undefined;
let previousDisabled: string | undefined;
let previousRuntimeRole: string | undefined;
let previousAgentDir: string | undefined;
/** #301: disposable Pi agent-data directory for this test. Raw (non-Git)
 * checkpoints are stored under <agentDir>/sessions/pi-review-gate/<session>/,
 * so tests never touch the real home directory. */
export let testAgentDir = "";

/** Activation dependencies for fake hosts that never emit a session_start
 * with a live session manager: the scope that live session would provide. */
export function testActivation(sessionId = "entrypoint-test-session") {
  return { initialCheckpointScope: { agentDir: testAgentDir, sessionId } };
}

beforeEach(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  testAgentDir = mkdtempSync(join(tmpdir(), "prg-entrypoint-agent-"));
  process.env.PI_CODING_AGENT_DIR = testAgentDir;
  previousConfig = process.env.PI_REVIEW_GATE_CONFIG;
  previousDisabled = process.env.PI_REVIEW_GATE_DISABLED;
  // Hermetic top-level surface: an inherited executor role would divert
  // activate() to the executor runtime branch (orchestrated workers set it).
  previousRuntimeRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(testAgentDir, { recursive: true, force: true });
  if (previousConfig === undefined) delete process.env.PI_REVIEW_GATE_CONFIG;
  else process.env.PI_REVIEW_GATE_CONFIG = previousConfig;
  if (previousDisabled === undefined) delete process.env.PI_REVIEW_GATE_DISABLED;
  else process.env.PI_REVIEW_GATE_DISABLED = previousDisabled;
  if (previousRuntimeRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = previousRuntimeRole;
});

/** Registry for lifecycle fixtures that need admitted native operations,
 * not just delivery of the preflight hooks. */
export function reviewToolRegistry() {
  let active = ["write", "read", "bash"];
  const definitions = new Map<string, Record<string, unknown>>(active.map(name =>
    [name, { name, description: `Fixture ${name}`, exposure: "direct" }]));
  return {
    registerTool(tool: Record<string, unknown>) {
      definitions.set(String(tool.name), tool);
      if (tool.exposure !== "hidden") active.push(String(tool.name));
    },
    getAllTools: () => [...definitions.values()].map(tool => ({ ...tool })),
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) { active = [...names]; },
  };
}

export const indexTestConfig = {
  enabled: true,
  maxCorrectionCycles: 3,
  implementationGuidanceAfterCorrectionAttempts: 1,
  maxPatchBytes: 200_000,
  maxFileBytes: 1_048_576,
  maxSnapshotBytes: 52_428_800,
  retainBundles: "never",
} as const;
export function countingPassReviewer(id: string, invocationPath: string) {
  return {
    id,
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "process.stdin.resume();",
          `process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:${JSON.stringify(`${id} passed`)},findings:[]})));`,
        ].join(""),

      ],
      timeoutMs: 15000,
    },
  };
}

/** countingPassReviewer that also appends the full review prompt (the
 *  request context included) so tests can inspect what a reviewer saw. */
export function countingPassReviewerWithPromptDump(id: string, invocationPath: string, promptPath: string, cwdPath?: string) {
  return {
    id,
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          ...(cwdPath ? [`fs.writeFileSync(${JSON.stringify(cwdPath)},process.cwd());`] : []),
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          "let prompt='';",
          "process.stdin.on('data',(chunk)=>{prompt+=chunk;});",
          `process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(promptPath)},prompt);process.stdout.write(JSON.stringify({verdict:'pass',summary:${JSON.stringify(`${id} passed`)},findings:[]}));});`,
        ].join(""),

      ],
      timeoutMs: 15000,
    },
  };
}

/** Canonical JSON with sorted object keys (same form the sidecar integrity
 *  hash uses), for simulating superseded-format sidecars in tests. */
export function stableJsonForTest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJsonForTest).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJsonForTest(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Recursively removes every displayLabel key (simulating a superseded-format
 *  sidecar whose results never carried a snapshotted identity). */
export function stripDisplayLabels(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDisplayLabels);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key === "displayLabel") delete record[key];
      else record[key] = stripDisplayLabels(record[key]);
    }
  }
  return value;
}

/** Like countingPassReviewer but records an explicit readiness marker and then
 *  blocks until the parent test writes the release file, so a settings change
 *  can be scripted while the invocation is provably still in flight. A verdict
 *  marker is written only once the release gate opens and the verdict is about
 *  to be emitted, giving the parent a deterministic not-yet-settled probe.
 *  Same poll-for-release pattern as the clean-exit-order decider fixture. */
export function releaseGatedCountingPassReviewer(
  id: string, invocationPath: string, startedPath: string, releasePath: string, emittedPath: string,
  verdict: "pass" | "needs_changes" = "pass",
) {
  return {
    id,
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: [
        "-e",
        [
          "const fs=require('node:fs');",
          `const invocationPath=${JSON.stringify(invocationPath)};`,
          "const count=fs.existsSync(invocationPath)?Number(fs.readFileSync(invocationPath,'utf8')):0;",
          "fs.writeFileSync(invocationPath,String(count+1));",
          `fs.writeFileSync(${JSON.stringify(startedPath)},'started');`,
          "const timer=setInterval(()=>{",
          `if(!fs.existsSync(${JSON.stringify(releasePath)}))return;`,
          "clearInterval(timer);",
          `fs.writeFileSync(${JSON.stringify(emittedPath)},'emitted');`,
          `process.stdout.write(JSON.stringify({verdict:${JSON.stringify(verdict)},summary:${JSON.stringify(verdict === "pass" ? `${id} passed` : `${id} requested changes`)},findings:[]}));`,
          "},10);",
        ].join(""),

      ],
      timeoutMs: 15000,
    },
  };
}

export async function runFirstReviewSession(dir: string, sessionFile: string) {
  const first = createSessionRuntime("conversation-a", sessionFile, dir);
  await activate(first.pi);
  await trigger(first.hooks, "session_start", { type: "session_start", reason: "startup" }, first.ctx);
  await trigger(first.hooks, "input", { cwd: dir, text: "implement the change", source: "user" }, first.ctx);
  await trigger(first.hooks, "before_agent_start", { cwd: dir }, first.ctx);
  await writeFile(join(dir, "index.ts"), "v1\n", "utf8");
  await trigger(first.hooks, "tool_call", { cwd: dir, toolName: "bash", input: { command: "fixture-update reconcile-evidence" } }, first.ctx);
  await triggerAgentEnd(first.hooks, {
    cwd: dir,
    messages: [{ role: "assistant", content: "first assistant summary" }],
  });
  await trigger(first.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, first.ctx);
  return first;
}

/** Recover the raw bundle directory from a transmission's immutable pass line.
 *  Production joins that path with `node:path`, so its final two segments carry
 *  the host's own separator: the suffix here is the host-native delimiter plus
 *  the complete `reviews` segment and the requested zero-padded sequence, which
 *  keeps a stale or misplaced bundle from matching. The returned prefix is the
 *  untouched raw text before that suffix, never a normalized path. */
export function extractBundleDir(message: string, reviewSequence: number): string {
  const suffix = `${sep}${join("reviews", String(reviewSequence).padStart(4, "0"))}`;
  const line = message.split("\n").find((entry) => entry.startsWith("Complete immutable pass evidence: "));
  assert.ok(line, "transmission includes the immutable pass path");
  const passDir = line.slice("Complete immutable pass evidence: ".length);
  assert.ok(passDir.endsWith(suffix), `pass evidence path ends with the host-native ${suffix} suffix`);
  return passDir.slice(0, -suffix.length);
}

export async function trigger(hooks: Map<string, Array<(...args: unknown[]) => unknown>>, name: string, ...args: unknown[]): Promise<void> {
  for (const handler of hooks.get(name) ?? []) {
    await handler(...args);
  }
}

/** Escape a literal string for use inside a RegExp constructor. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a minimal Pi host + session context for session_start integration
 * tests, mirroring the runtime helper used by the conversation-restore test.
 */
export function createSessionRuntime(
  sessionId: string,
  file: string,
  cwd: string,
  capture?: { reviewSettings?: (handler: (args: string, ctx: unknown) => Promise<void>) => void },
) {
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const notices: string[] = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const sent: Array<{ message: string; options: unknown }> = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, options.handler);
      if (name === "review-settings") capture?.reviewSettings?.(options.handler);
    },
    appendEntry(type: string, data: unknown) { entries.push({ type, data }); },
    notify(message: string) { notices.push(message); },
    sendUserMessage(message: string, options: unknown) { sent.push({ message, options }); },
  };
  const ctx = {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => file,
      getCwd: () => cwd,
    },
  };
  return { hooks, notices, entries, sent, commands, pi, ctx };
}

/** Fire the hook pair Pi emits when a turn has no further automatic work:
 *  agent_end (one per low-level run) followed by agent_settled (once, after
 *  retries, compaction retries, and queued continuations have drained). */
export async function triggerAgentEnd(hooks: Map<string, Array<(...args: unknown[]) => unknown>>, ...args: unknown[]): Promise<void> {
  await trigger(hooks, "agent_end", ...args);
  await trigger(hooks, "agent_settled", ...args);
}

export async function triggerResults(hooks: Map<string, Array<(...args: unknown[]) => unknown>>, name: string, ...args: unknown[]): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of hooks.get(name) ?? []) {
    results.push(await handler(...args));
  }
  return results.filter((result) => result !== undefined);
}

/** Invoke a registered tool through Pi's native order: assistant message_end,
 * tool_execution_start, per-member tool_call preflight, execute callback, and
 * finally tool_result only when the callback ran. */
export async function invokeNativeToolCall(
  hooks: Map<string, Array<(...args: unknown[]) => unknown>>,
  tool: { name: string; execute: (...args: any[]) => Promise<unknown> },
  toolCallId: string,
  params: Record<string, unknown>,
  ctx?: unknown,
  validatedParams: Record<string, unknown> = params,
): Promise<Record<string, unknown>> {
  await trigger(hooks, "message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: toolCallId, name: tool.name, arguments: params }],
    },
  }, ctx);
  await trigger(hooks, "tool_execution_start", { toolCallId, toolName: tool.name, args: validatedParams }, ctx);
  const decisions = await triggerResults(hooks, "tool_call", { toolCallId, toolName: tool.name, input: validatedParams }, ctx);
  const block = decisions.find((result) => isRecord(result) && result.block === true) as { reason?: string } | undefined;
  if (block) return { isError: true, content: [{ type: "text", text: block.reason ?? "Blocked before execution." }] };

  const value = await tool.execute(toolCallId, validatedParams, undefined, undefined, ctx);
  const result = isRecord(value) ? value : {};
  await trigger(hooks, "tool_result", {
    toolCallId,
    toolName: tool.name,
    input: validatedParams,
    result,
    isError: result.isError === true,
  }, ctx);
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (hasContent(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

export async function waitForCondition(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), "condition became true before timeout");
}
