import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activate } from "../src/index";
import registerBackgroundShell from "../src/background-shell";
import { EXECUTION_TOOL_NAMES } from "../src/execution/tool";
import { NativeToolCallPreflight } from "../src/tool-call-preflight";
import { toolCallFingerprint } from "../src/tool-call-fingerprint";

type Call = { id: string; name: string; input: Record<string, unknown> };
type AttemptOutcome =
  | "success" | "error" | "returned-error" | "text-error" | "unknown"
  /** Refused by another policy after this guard admitted the call, unrecorded. */
  | "policy-blocked"
  /** The composed protection seam refuses the admitted call (#557). */
  | "policy-refusal" | "policy-malformed" | "policy-timeout";
type StartLiveness = "active" | "unknown" | "inactive";
type NativeBatchResult = {
  decisions: Array<{ block: boolean; reason?: string }>;
  ran: Call[];
  toolResults: number;
  nativeToolResults: Array<Record<string, unknown>>;
};

function nativePiHarness(options: {
  shellStart?: (fingerprint: string) => { state: StartLiveness; identity?: string };
  subtaskStart?: (fingerprint: string) => { state: StartLiveness; identity?: string };
} = {}) {
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  let toolResultCount = 0;
  const preflight = new NativeToolCallPreflight({
    shellStartLiveness: options.shellStart,
    subtaskStartLiveness: options.subtaskStart,
  });
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
  };
  assert.equal(preflight.registerLifecycleHooks(pi), true);
  assert.equal(preflight.registerToolCallHook(pi), true);
  return {
    hooks,
    async emit(name: string, ...args: unknown[]): Promise<unknown[]> {
      if (name === "tool_result") toolResultCount += 1;
      const results: unknown[] = [];
      for (const handler of hooks.get(name) ?? []) results.push(await handler(...args));
      return results;
    },
    async emitToolResult(event: Record<string, unknown>): Promise<Record<string, unknown>> {
      toolResultCount += 1;
      let currentEvent = { ...event };
      for (const handler of hooks.get("tool_result") ?? []) {
        const result = await handler(currentEvent);
        if (typeof result === "object" && result !== null && !Array.isArray(result)) {
          currentEvent = { ...currentEvent, ...result as Record<string, unknown> };
        }
      }
      return currentEvent;
    },
    admittedSubmittedFingerprint(toolCallId: string, toolName: string): string | undefined {
      return preflight.admittedSubmittedFingerprint(toolCallId, toolName);
    },
    observeReturnedError(toolCallId: string, toolName: string): void {
      preflight.observeReturnedError(toolCallId, toolName);
    },
    /** The #1044 admission query over the same composed event shape. */
    hasLiveCodemodeParent(args: unknown[]): boolean {
      return preflight.hasLiveCodemodeParent(args);
    },
    /**
     * The composed entrypoint seam: the tool-protection authority refuses a call
     * this guard already admitted, before its callback could run. `auditTimeout`
     * is what the entrypoint passes for a confirmed pre-execution auditor
     * timeout (#557).
     */
    markPolicyBlocked(toolCallId: string, toolName: string, reason: string, auditTimeout = false) {
      return preflight.markPolicyBlocked(toolCallId, toolName, reason, auditTimeout);
    },
    /** Simulates pi 1.0's nested seam: tool_execution_start then tool_call, each carrying parentToolCallId. */
    async emitNestedCall(
      parentToolCallId: string,
      nested: Call,
      options: { skipStart?: boolean } = {},
    ): Promise<{ block: boolean; reason?: string }> {
      if (!options.skipStart) {
        await this.emit("tool_execution_start", {
          toolCallId: nested.id,
          toolName: nested.name,
          args: nested.input,
          parentToolCallId,
        });
      }
      const results = await this.emit("tool_call", {
        toolCallId: nested.id,
        toolName: nested.name,
        input: nested.input,
        parentToolCallId,
      });
      const decision = results.find((candidate) => candidate !== undefined) as { block?: boolean; reason?: string } | undefined;
      return { block: decision?.block === true, ...(decision?.reason ? { reason: decision.reason } : {}) };
    },
    /** A nested executed call reaches tool_result handlers with the structured isError flag. */
    async emitNestedToolResult(
      parentToolCallId: string,
      nested: Call,
      outcome: AttemptOutcome,
    ): Promise<Record<string, unknown>> {
      if (outcome === "returned-error") preflight.observeReturnedError(nested.id, nested.name);
      return this.emitToolResult({
        type: "tool_result",
        toolCallId: nested.id,
        toolName: nested.name,
        input: nested.input,
        content: [{ type: "text", text: outcome === "success" ? "completed" : "Error: operation did not complete" }],
        details: outcome === "returned-error" ? { diagnostic: "the extension returned a structured error" } : {},
        ...(outcome === "unknown" ? {} : { isError: outcome === "error" }),
      });
    },
    toolResultCount(): number {
      return toolResultCount;
    },
  };
}

/** Simulates Pi 0.87.1's native batch seam: message_end, then for each member
 * tool_execution_start BEFORE tool_call preflight for each member, with ALL
 * member preflights before any execution. Pi's validated hook input drops
 * optional nulls; blocked calls produce no extension tool_result.
 *
 * `refuseDuringPreflight` models the composed entrypoint seam instead: the
 * protection authority's refusal for a member lands inside that member's
 * `tool_call` handling, before the next member's preflight is dispatched. That is
 * the only ordering in which a same-batch sibling can observe an earlier
 * member's audit outcome (#557); the default keeps the batch-wide ordering every
 * other suite relies on. */
async function dispatchNativeBatch(
  runtime: ReturnType<typeof nativePiHarness>,
  calls: Array<Call | { id: string; name: string; input?: Record<string, unknown> }>,
  outcomes: AttemptOutcome[] = [],
  options: { refuseDuringPreflight?: boolean } = {},
): Promise<NativeBatchResult> {
  const resultsBefore = runtime.toolResultCount();
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.input })),
    },
  });

  const decisions: Array<{ block: boolean; reason?: string }> = [];
  const ran: Call[] = [];
  const nativeToolResults: Array<Record<string, unknown>> = [];
  const refusedDuringPreflight = new Set<number>();
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!;
    const input = call.input
      ? Object.fromEntries(Object.entries(call.input).filter(([, value]) => value !== null))
      : undefined;
    await runtime.emit("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: input });
    const results = await runtime.emit("tool_call", {
      toolCallId: call.id,
      toolName: call.name,
      ...(input ? { input } : {}),
    });
    const result = results.find((candidate) => candidate !== undefined) as { block?: boolean; reason?: string } | undefined;
    decisions.push({ block: result?.block === true, ...(result?.reason ? { reason: result.reason } : {}) });
    if (!options.refuseDuringPreflight || result?.block === true || !call.input) continue;
    if (composePolicyRefusal(runtime, call as Call, outcomes[index] ?? "success")) refusedDuringPreflight.add(index);
  }
  // Pi completes the entire native batch preflight before running any member.
  // A same-batch duplicate cannot claim an earlier result at block time.
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!;
    if (decisions[index]!.block || refusedDuringPreflight.has(index) || !call.input) continue;
    const outcome = outcomes[index] ?? "success";
    // Another policy can block after this guard admits the call. It has no
    // observed result, so it earns no retry entitlement.
    if (composePolicyRefusal(runtime, call as Call, outcome)) continue;
    ran.push(call as Call);
    const resultDetails = outcome === "returned-error"
      ? { diagnostic: "the extension returned a structured error" }
      : outcome === "text-error"
        ? { diagnostic: "text looks like an error, but no structured failure was returned" }
        : {};
    const hookEvent: Record<string, unknown> = {
      type: "tool_result",
      toolCallId: call.id,
      toolName: call.name,
      input: call.input,
      content: [{ type: "text", text: outcome === "success" ? "completed" : "Error: operation did not complete" }],
      details: resultDetails,
      // Pi 0.87.1's execute wrapper reports fulfilled calls as nonerrors and
      // copies content/details (not the extension result's top-level isError).
      ...(outcome === "unknown" ? {} : { isError: outcome === "error" }),
    };
    if (outcome === "returned-error") runtime.observeReturnedError(call.id, call.name);
    nativeToolResults.push(await runtime.emitToolResult(hookEvent));
  }
  return { decisions, ran, toolResults: runtime.toolResultCount() - resultsBefore, nativeToolResults };
}

function call(id: string, name: string, input: Record<string, unknown>): Call {
  return { id, name, input };
}

/**
 * Compose one post-admission policy refusal the way the entrypoint's `tool_call`
 * observer does: the refusal is recorded on this guard's own admitted record, and
 * the call never runs. A confirmed pre-execution auditor timeout is recorded as a
 * refusal that started nothing; every other refusal keeps the ordinary blocked
 * accounting. Returns true when the call must be treated as not executed.
 */
function composePolicyRefusal(
  runtime: ReturnType<typeof nativePiHarness>,
  call: Call,
  outcome: AttemptOutcome,
): boolean {
  if (outcome === "policy-blocked") return true;
  if (outcome !== "policy-refusal" && outcome !== "policy-malformed" && outcome !== "policy-timeout") return false;
  const auditTimeout = outcome === "policy-timeout";
  const reason = auditTimeout
    ? `Tool protection: audit unavailable — Auditor timed out after 10000ms. The proposed ${call.name} call was not run.`
    : outcome === "policy-malformed"
      ? `Tool protection: invalid auditor response — tool protection decision payload is empty. The proposed ${call.name} call was not run.`
      : `Tool protection: FAIL — the auditor denied this ${call.name} call. The call did not run.`;
  const recorded = runtime.markPolicyBlocked(call.id, call.name, reason, auditTimeout);
  assert.ok(recorded, `the composed seam records the refusal on admitted call ${call.id}`);
  return true;
}

function onlyDecisionBatch(
  runtime: ReturnType<typeof nativePiHarness>,
  calls: Call[],
): Promise<NativeBatchResult> {
  return dispatchNativeBatch(runtime, calls);
}

test("activate registers duplicate preflight lifecycle hooks in primary and Pi executor roles", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-gate-duplicate-hooks-"));
  const configPath = join(root, "review-gate.json");
  const savedConfig = process.env.PI_REVIEW_GATE_CONFIG;
  const savedDisabled = process.env.PI_REVIEW_GATE_DISABLED;
  const savedRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  try {
    await writeFile(configPath, JSON.stringify({
      enabled: true,
      maxCorrectionCycles: 3,
      implementationGuidanceAfterCorrectionAttempts: 1,
      maxPatchBytes: 200_000,
      maxFileBytes: 1_048_576,
      maxSnapshotBytes: 52_428_800,
      retainBundles: "never",
    }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;

    for (const role of ["primary", "executor"] as const) {
      const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const pi = {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          hooks.set(name, [...(hooks.get(name) ?? []), handler]);
        },
      };
      if (role === "executor") process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
      else delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
      await activate(pi);
      for (const name of ["message_end", "tool_call", "tool_execution_start", "tool_execution_end", "tool_result", "session_start", "session_shutdown"]) {
        assert.ok(hooks.has(name), `${role} registered ${name}`);
      }
      for (const handler of hooks.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" });
    }
  } finally {
    if (savedConfig === undefined) delete process.env.PI_REVIEW_GATE_CONFIG;
    else process.env.PI_REVIEW_GATE_CONFIG = savedConfig;
    if (savedDisabled === undefined) delete process.env.PI_REVIEW_GATE_DISABLED;
    else process.env.PI_REVIEW_GATE_DISABLED = savedDisabled;
    if (savedRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
    else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = savedRole;
    await rm(root, { recursive: true, force: true });
  }
});

test("native registered hooks block A→A→A after a completed operation without rerunning it", async () => {
  const runtime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "test -f output.txt" });
  const first = await onlyDecisionBatch(runtime, [a("a1")]);
  assert.deepEqual(first.decisions.map((decision) => decision.block), [false]);
  const second = await onlyDecisionBatch(runtime, [a("a2")]);
  assert.deepEqual(second.decisions.map((decision) => decision.block), [true]);
  assert.equal(second.decisions[0]?.reason, "Duplicate bash blocked: member 1 (bash) of 1 matches an identical request in the immediately preceding native tool group; this member did not run. Review any existing command result and the current workspace state.");
  const third = await onlyDecisionBatch(runtime, [a("a3")]);
  assert.deepEqual(third.decisions.map((decision) => decision.block), [true]);
  assert.equal(third.decisions[0]?.reason, "Duplicate bash blocked: member 1 (bash) of 1 follows an identical request that was blocked before execution; this member did not run. Review any existing command result and the current workspace state.");
  assert.equal(first.ran.length + second.ran.length + third.ran.length, 1);
});

test("an observed operation failure earns one adjacent retry, then reports repeated failures or repeated calls truthfully", async () => {
  for (const retryOutcome of ["error", "success"] as const) {
    const runtime = nativePiHarness();
    const a = (id: string) => call(id, "bash", { command: "run deterministic check" });
    const first = await dispatchNativeBatch(runtime, [a("first")], ["error"]);
    assert.equal(first.decisions[0]?.block, false);
    assert.equal(first.nativeToolResults[0]?.isError, true, "Pi's wrapper error flag remains authoritative");
    const retry = await dispatchNativeBatch(runtime, [a("retry")], [retryOutcome]);
    assert.equal(retry.decisions[0]?.block, false, "one retry follows an observed execution error");
    const third = await onlyDecisionBatch(runtime, [a("third")]);
    assert.equal(third.decisions[0]?.block, true);
    if (retryOutcome === "error") {
      assert.equal(third.decisions[0]?.reason, "Duplicate bash blocked after repeated failures: member 1 (bash) of 1 follows two identical executions that failed; this member did not run. Review any existing command result and the current workspace state.");
    } else {
      assert.equal(third.decisions[0]?.reason, "Repeated calls blocked: member 1 (bash) of 1 follows an identical execution that succeeded; this member did not run. Review any existing command result and the current workspace state.");
    }
  }
});

test("duplicate blockers name each approved request cause without changing member positions", async () => {
  const batchInput = { command: "repeat-safe-check" };
  const sameBatchRuntime = nativePiHarness();
  const sameBatch = await onlyDecisionBatch(sameBatchRuntime, [
    call("batch-other", "read", { path: "other.txt" }),
    call("batch-first", "bash", batchInput),
    call("batch-duplicate", "bash", batchInput),
  ]);
  assert.equal(sameBatch.decisions[2]?.reason, "Duplicate bash blocked: member 3 (bash) of 3 matches an earlier identical request in this native batch; this member did not run. Review any existing command result and the current workspace state.");

  const precedingRuntime = nativePiHarness();
  await onlyDecisionBatch(precedingRuntime, [call("preceding-success", "bash", batchInput)]);
  const preceding = await onlyDecisionBatch(precedingRuntime, [call("preceding-repeat", "bash", batchInput)]);
  assert.equal(preceding.decisions[0]?.reason, "Duplicate bash blocked: member 1 (bash) of 1 matches an identical request in the immediately preceding native tool group; this member did not run. Review any existing command result and the current workspace state.");

  const blockedRuntime = nativePiHarness();
  await blockedRuntime.emit("message_end", {
    message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: batchInput }] },
  });
  const missingIdentity = await blockedRuntime.emit("tool_call", { toolCallId: "missing", toolName: "bash", input: batchInput });
  assert.equal((missingIdentity[0] as { block?: boolean }).block, true);
  const afterBlocked = await onlyDecisionBatch(blockedRuntime, [call("after-blocked", "bash", batchInput)]);
  assert.equal(afterBlocked.decisions[0]?.reason, "Duplicate bash blocked: member 1 (bash) of 1 follows an identical request that was blocked before execution; this member did not run. Review any existing command result and the current workspace state.");

  const unknownRuntime = nativePiHarness();
  await dispatchNativeBatch(unknownRuntime, [call("unknown-outcome", "bash", batchInput)], ["policy-blocked"]);
  const afterUnknown = await onlyDecisionBatch(unknownRuntime, [call("after-unknown", "bash", batchInput)]);
  assert.equal(afterUnknown.decisions[0]?.reason, "Duplicate bash blocked: member 1 (bash) of 1 matches an adjacent request whose execution outcome was not observed; this member did not run. Review any existing command result and the current workspace state.");
});

test("active start feedback omits unavailable job and execution identities", async () => {
  let shellState: StartLiveness = "inactive";
  const shellRuntime = nativePiHarness({ shellStart: () => ({ state: shellState }) });
  const shell = (id: string) => call(id, "ShellStart", { command: "sleep safely" });
  assert.equal((await onlyDecisionBatch(shellRuntime, [shell("shell-first")])).decisions[0]?.block, false);
  shellState = "active";
  const activeShell = await onlyDecisionBatch(shellRuntime, [shell("shell-again")]);
  assert.equal(activeShell.decisions[0]?.reason, "Duplicate ShellStart blocked: member 1 (ShellStart) of 1 matches an earlier start with an active job; this member started no job.");

  let subtaskState: StartLiveness = "inactive";
  const subtaskRuntime = nativePiHarness({ subtaskStart: () => ({ state: subtaskState }) });
  const subtasks = (id: string) => call(id, "SubtasksStart", {
    tasks: [{ title: "bounded task", instructions: "work safely", acceptanceCriteria: ["done"] }],
  });
  assert.equal((await onlyDecisionBatch(subtaskRuntime, [subtasks("subtask-first")])).decisions[0]?.block, false);
  subtaskState = "active";
  const activeSubtasks = await onlyDecisionBatch(subtaskRuntime, [subtasks("subtask-again")]);
  assert.equal(activeSubtasks.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 matches an earlier identical start with active work; this member created no group or tasks.");
});

test("unknown start liveness does not invent an earlier identical start on a first call", async () => {
  const shellRuntime = nativePiHarness();
  const shell = await onlyDecisionBatch(shellRuntime, [call("shell-first", "ShellStart", { command: "sleep safely" })]);
  assert.equal(shell.decisions[0]?.reason, "Duplicate ShellStart blocked: member 1 (ShellStart) of 1 could not verify whether an identical job is active; this member started no job.");
  assert.deepEqual(shell.ran, []);

  const subtaskRuntime = nativePiHarness();
  const subtasks = await onlyDecisionBatch(subtaskRuntime, [call("subtasks-first", "SubtasksStart", { tasks: [] })]);
  assert.equal(subtasks.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 could not verify whether identical work is active; this member created no group or tasks.");
  assert.deepEqual(subtasks.ran, []);
});

test("tool-specific duplicate feedback uses only observed results and approved next-step text", async () => {
  const resultTools: Array<[string, Record<string, unknown>]> = [
    ["read", { path: "RESULT-SECRET-read" }],
    ["grep", { pattern: "RESULT-SECRET-grep" }],
    ["find", { name: "RESULT-SECRET-find" }],
    ["ls", { path: "RESULT-SECRET-ls" }],
    ["WebFetch", { url: "https://example.test/RESULT-SECRET-fetch" }],
    ["WebSearch", { query: "RESULT-SECRET-search" }],
  ];
  for (const [name, input] of resultTools) {
    const sameBatchRuntime = nativePiHarness();
    const sameBatch = await onlyDecisionBatch(sameBatchRuntime, [
      call(`${name}-same-batch-first`, name, input),
      call(`${name}-same-batch-repeat`, name, input),
    ]);
    assert.equal(sameBatch.decisions[1]?.reason, `Duplicate ${name} blocked: member 2 (${name}) of 2 matches an earlier identical request in this native batch; this member did not run. This blocked member produced no result.`);

    const sameBatchNoResultRuntime = nativePiHarness();
    const sameBatchNoResult = await dispatchNativeBatch(sameBatchNoResultRuntime, [
      call(`${name}-same-batch-no-result`, name, input),
      call(`${name}-same-batch-no-result-repeat`, name, input),
    ], ["policy-blocked"]);
    assert.equal(sameBatchNoResult.decisions[1]?.reason, `Duplicate ${name} blocked: member 2 (${name}) of 2 matches an earlier identical request in this native batch; this member did not run. This blocked member produced no result.`);

    const observedRuntime = nativePiHarness();
    await onlyDecisionBatch(observedRuntime, [call(`${name}-observed`, name, input)]);
    const observed = await onlyDecisionBatch(observedRuntime, [call(`${name}-observed-repeat`, name, input)]);
    assert.equal(observed.decisions[0]?.reason, `Duplicate ${name} blocked: member 1 (${name}) of 1 matches an identical request in the immediately preceding native tool group; this member did not run. Use the returned result.`);

    const noResultRuntime = nativePiHarness();
    await dispatchNativeBatch(noResultRuntime, [call(`${name}-no-result`, name, input)], ["policy-blocked"]);
    const noResult = await onlyDecisionBatch(noResultRuntime, [call(`${name}-no-result-repeat`, name, input)]);
    assert.equal(noResult.decisions[0]?.reason, `Duplicate ${name} blocked: member 1 (${name}) of 1 matches an adjacent request whose execution outcome was not observed; this member did not run. This blocked member produced no result.`);
    assert.doesNotMatch(noResult.decisions[0]?.reason ?? "", /RESULT-SECRET/);
  }

  const tailored: Array<[string, Record<string, unknown>, string]> = [
    ["bash", { command: "SECRET-bash" }, "Review any existing command result and the current workspace state."],
    ["powershell", { command: "SECRET-powershell" }, "Review any existing command result and the current workspace state."],
    ["ApplyPatch", { patch: "SECRET-patch" }, "Revalidate the intended patch against the current file contents and any prior patch outcome before making further edits."],
    ["SubtasksInspect", { executionId: "SECRET-execution" }, "No inspection snapshot was taken by this member. Event-driven completion notifications mean you don't have to poll; a purposeful status check is fine whenever it informs a decision, including a periodic one, and SubtasksWatch can arm a future checkpoint while work continues — call it again after it fires to arm the next one."],
    ["ShellList", {}, "Use the evidence already available."],
    ["ShellStart", { command: "SECRET-start" }, ""],
    ["SubtasksStart", { tasks: [] }, ""],
  ];
  for (const [name, input, nextStep] of tailored) {
    const runtime = nativePiHarness({
      shellStart: () => ({ state: "inactive" }),
      subtaskStart: () => ({ state: "inactive" }),
    });
    const duplicate = await onlyDecisionBatch(runtime, [
      call(`${name}-first`, name, input),
      call(`${name}-duplicate`, name, input),
    ]);
    const base = `Duplicate ${name} blocked: member 2 (${name}) of 2 matches an earlier identical request in this native batch; this member did not run.`;
    assert.equal(duplicate.decisions[1]?.reason, nextStep ? `${base} ${nextStep}` : base);
    assert.doesNotMatch(duplicate.decisions[1]?.reason ?? "", /SECRET-|correction tool|retry/i);
  }
});

test("runtime correlation feedback preserves earlier allowed decisions and does not invent results", async () => {
  const uncorrelatedRuntime = nativePiHarness();
  const uncorrelated = await uncorrelatedRuntime.emit("tool_call", {
    toolCallId: "unmatched-read",
    toolName: "read",
    input: { path: "UNCORRELATED-SECRET" },
  });
  const uncorrelatedReason = (uncorrelated[0] as { block?: boolean; reason?: string }).reason ?? "";
  assert.equal(uncorrelatedReason, "Tool group blocked before execution: member 1 (read) had no matching assistant batch. This call did not run; any other calls before the next assistant message_end will also be blocked. This blocked member produced no result.");
  assert.doesNotMatch(uncorrelatedReason, /UNCORRELATED-SECRET|earlier result/);

  const uncorrelatedStart = await uncorrelatedRuntime.emit("tool_call", {
    toolCallId: "unmatched-start",
    toolName: "SubtasksStart",
    input: { tasks: [] },
  });
  const uncorrelatedStartReason = (uncorrelatedStart[0] as { block?: boolean; reason?: string }).reason ?? "";
  assert.doesNotMatch(uncorrelatedStartReason, /earlier start|existing group|execution identity|worker usage/);

  const runtime = nativePiHarness();
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "allowed-first", name: "bash", arguments: { command: "safe" } },
        { type: "toolCall", id: "mismatched-second", name: "read", arguments: { path: "CORRELATION-SECRET" } },
      ],
    },
  });
  const allowed = await runtime.emit("tool_call", { toolCallId: "allowed-first", toolName: "bash", input: { command: "safe" } });
  assert.equal((allowed[0] as { block?: boolean } | undefined)?.block, undefined);
  const mismatched = await runtime.emit("tool_call", { toolCallId: "mismatched-second", toolName: "not-read", input: { path: "CORRELATION-SECRET" } });
  const reason = (mismatched[0] as { block?: boolean; reason?: string }).reason ?? "";
  assert.match(reason, /^Tool group blocked before execution: member 2 \(read\) did not match the submitted native batch\./);
  assert.match(reason, /This member and any remaining calls before the next assistant message are blocked; earlier preflight decisions were not revoked\./);
  assert.match(reason, /This blocked member produced no result\.$/);
  assert.doesNotMatch(reason, /all 2 tool calls|earlier group|existing group|CORRELATION-SECRET/);
});

test("structured ShellStart and SubtasksStart return failures become truthful Pi errors and earn one retry", async () => {
  const cases = [
    {
      name: "ShellStart",
      input: { command: "sleep 30", label: "worker" },
      runtime: () => nativePiHarness({ shellStart: () => ({ state: "inactive" }) }),
    },
    {
      name: "SubtasksStart",
      input: { tasks: [{ title: "one", instructions: "work", acceptanceCriteria: ["done"] }] },
      runtime: () => nativePiHarness({ subtaskStart: () => ({ state: "inactive" }) }),
    },
  ];
  for (const { name, input, runtime: createRuntime } of cases) {
    const runtime = createRuntime();
    const makeCall = (id: string) => call(id, name, input);
    const first = await dispatchNativeBatch(runtime, [makeCall(`${name}-failed`)], ["returned-error"]);
    assert.equal(first.decisions[0]?.block, false, `${name} runs before returning its error`);
    assert.equal(first.nativeToolResults[0]?.isError, true, `${name} error is reflected in Pi's final tool result`);
    assert.deepEqual(first.nativeToolResults[0]?.details, { diagnostic: "the extension returned a structured error" });
    assert.match((first.nativeToolResults[0]?.content as Array<{ text: string }>)[0]?.text ?? "", /^Error:/);

    const retry = await dispatchNativeBatch(runtime, [makeCall(`${name}-retry`)], ["success"]);
    assert.equal(retry.decisions[0]?.block, false, `${name} permits exactly one adjacent retry`);
    assert.equal(retry.nativeToolResults[0]?.isError, false, "a successful async start remains a success");

    const third = await onlyDecisionBatch(runtime, [makeCall(`${name}-third`)]);
    assert.equal(third.decisions[0]?.block, true, `${name} blocks a third identical operation`);
    assert.match(third.decisions[0]?.reason ?? "", /follows an identical execution that succeeded; this member did not run\./);
  }
});

test("structured returned errors from every non-start owned tool become Pi errors and permit only one retry", async () => {
  const names = [
    "ShellList", "ShellLog", "ShellSend", "ShellStop",
    "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue",
    "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels",
  ];
  for (const name of names) {
    const runtime = nativePiHarness();
    const makeCall = (id: string) => call(id, name, {});
    const first = await dispatchNativeBatch(runtime, [makeCall(`${name}-failed`)], ["returned-error"]);
    assert.equal(first.decisions[0]?.block, false, `${name} runs before returning its error`);
    assert.equal(first.nativeToolResults[0]?.isError, true, `${name} explicit returned error reaches Pi's final result`);
    assert.deepEqual(first.nativeToolResults[0]?.details, { diagnostic: "the extension returned a structured error" }, `${name} details are preserved`);
    assert.equal(
      (first.nativeToolResults[0]?.content as Array<{ text: string }>)[0]?.text,
      "Error: operation did not complete",
      `${name} content is preserved`,
    );

    const retry = await dispatchNativeBatch(runtime, [makeCall(`${name}-retry`)], ["success"]);
    assert.equal(retry.decisions[0]?.block, false, `${name} permits one adjacent retry after its returned failure`);
    assert.equal(retry.nativeToolResults[0]?.isError, false, `${name} retry success stays successful`);

    const third = await onlyDecisionBatch(runtime, [makeCall(`${name}-third`)]);
    assert.equal(third.decisions[0]?.block, true, `${name} blocks a third identical operation`);
    assert.match(third.decisions[0]?.reason ?? "", /follows an identical execution that succeeded; this member did not run\./);
    assert.equal(third.toolResults, 0, `${name} third call never reaches execute`);
  }

  const textRuntime = nativePiHarness();
  const textualFailure = await dispatchNativeBatch(
    textRuntime,
    [call("shell-log-text-error", "ShellLog", { id: "missing" })],
    ["text-error"],
  );
  assert.equal(textualFailure.nativeToolResults[0]?.isError, false, "error-looking content alone does not change Pi's result flag");
  const repeatedText = await onlyDecisionBatch(textRuntime, [call("shell-log-text-repeat", "ShellLog", { id: "missing" })]);
  assert.equal(repeatedText.decisions[0]?.block, true);
  assert.doesNotMatch(repeatedText.decisions[0]?.reason ?? "", /after two observed operation failures/);
});

test("returned-error normalization covers every registered Shell and Subtasks tool name", async () => {
  const shellNames: string[] = [];
  registerBackgroundShell({
    registerTool(tool) { shellNames.push(tool.name); },
    on() {},
    sendMessage() {},
  });
  const names = [...shellNames, ...Object.values(EXECUTION_TOOL_NAMES)];
  assert.equal(new Set(names).size, names.length, "owned registration families have unique tool names");

  const runtime = nativePiHarness({
    shellStart: () => ({ state: "inactive" }),
    subtaskStart: () => ({ state: "inactive" }),
  });
  for (const [index, name] of names.entries()) {
    const result = await dispatchNativeBatch(
      runtime,
      [call(`owned-tool-${index}`, name, {})],
      ["returned-error"],
    );
    assert.equal(result.decisions[0]?.block, false, `${name} is admissible`);
    assert.equal(result.nativeToolResults[0]?.isError, true, `${name} is covered by returned-error normalization`);
  }
});

test("unknown outcomes and policy-blocked calls do not create retry entitlement", async () => {
  const unknownRuntime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "uncertain operation" });
  await dispatchNativeBatch(unknownRuntime, [a("unknown-1")], ["unknown"]);
  const afterUnknown = await onlyDecisionBatch(unknownRuntime, [a("unknown-2")]);
  assert.equal(afterUnknown.decisions[0]?.block, true);
  assert.match(afterUnknown.decisions[0]?.reason ?? "", /outcome was not observed/);

  const textRuntime = nativePiHarness();
  await dispatchNativeBatch(textRuntime, [a("text-only-error")], ["text-error"]);
  const afterTextOnlyError = await onlyDecisionBatch(textRuntime, [a("after-text-only-error")]);
  assert.equal(afterTextOnlyError.decisions[0]?.block, true);
  assert.doesNotMatch(afterTextOnlyError.decisions[0]?.reason ?? "", /after two observed operation failures/);

  const policyRuntime = nativePiHarness();
  const first = await dispatchNativeBatch(policyRuntime, [a("policy-1")], ["error"]);
  assert.equal(first.decisions[0]?.block, false);
  // This call is allowed by our guard but another policy hook blocks it. Pi's
  // preflight-start event precedes this hook and is not proof that our callback
  // ran; with no result, the operation outcome remains unknown.
  await dispatchNativeBatch(policyRuntime, [a("policy-2")], ["policy-blocked"]);
  const afterPolicyBlock = await onlyDecisionBatch(policyRuntime, [a("policy-3")]);
  assert.equal(afterPolicyBlock.decisions[0]?.block, true);
  assert.doesNotMatch(afterPolicyBlock.decisions[0]?.reason ?? "", /after two observed operation failures/);

  const ownedCall = (id: string) => call(id, "ShellLog", { id: "missing" });
  const ownedUnknownRuntime = nativePiHarness();
  await dispatchNativeBatch(ownedUnknownRuntime, [ownedCall("owned-unknown")], ["unknown"]);
  const afterOwnedUnknown = await onlyDecisionBatch(ownedUnknownRuntime, [ownedCall("owned-after-unknown")]);
  assert.equal(afterOwnedUnknown.decisions[0]?.block, true);
  assert.match(afterOwnedUnknown.decisions[0]?.reason ?? "", /outcome was not observed/);

  const ownedPolicyRuntime = nativePiHarness();
  await dispatchNativeBatch(ownedPolicyRuntime, [ownedCall("owned-failed")], ["returned-error"]);
  await dispatchNativeBatch(ownedPolicyRuntime, [ownedCall("owned-policy-blocked")], ["policy-blocked"]);
  const afterOwnedPolicyBlock = await onlyDecisionBatch(ownedPolicyRuntime, [ownedCall("owned-after-policy-block")]);
  assert.equal(afterOwnedPolicyBlock.decisions[0]?.block, true);
  assert.doesNotMatch(afterOwnedPolicyBlock.decisions[0]?.reason ?? "", /after two observed operation failures/);
});

test("across native groups only a call consecutive with the preceding group's last call is a duplicate", async () => {
  const run = async (firstInputs: string[], secondInputs: string[]): Promise<boolean[]> => {
    const runtime = nativePiHarness();
    const make = (prefix: string, values: string[]) => values.map((value, index) => call(`${prefix}-${index}`, "read", { path: value }));
    const first = await onlyDecisionBatch(runtime, make("first", firstInputs));
    assert.deepEqual(first.decisions.map((decision) => decision.block), firstInputs.map(() => false));
    return (await onlyDecisionBatch(runtime, make("second", secondInputs))).decisions.map((decision) => decision.block);
  };
  assert.deepEqual(await run(["A", "B", "C"], ["B", "D", "F"]), [false, false, false]);
  assert.deepEqual(await run(["B", "D", "F"], ["A", "B", "C"]), [false, false, false]);
  assert.deepEqual(await run(["A", "B"], ["A"]), [false], "A→B→A split across two groups");
  assert.deepEqual(await run(["A"], ["B", "A"]), [false, false], "A→B→A split the other way");
  assert.deepEqual(await run(["B", "A"], ["A", "B"]), [true, false], "A→A spans the group boundary");
});

test("later identical ShellStart and SubtasksStart members in one native batch are blocked selectively", async () => {
  const runtime = nativePiHarness({
    shellStart: () => ({ state: "inactive" }),
    subtaskStart: () => ({ state: "inactive" }),
  });
  const shell = { command: "sleep 30", label: "worker" };
  const subtasks = { tasks: [{ title: "one", instructions: "work", acceptanceCriteria: ["done"] }] };
  const result = await onlyDecisionBatch(runtime, [
    call("shell-1", "ShellStart", shell),
    call("shell-2", "ShellStart", shell),
    call("subtasks-1", "SubtasksStart", subtasks),
    call("subtasks-2", "SubtasksStart", subtasks),
  ]);
  assert.deepEqual(result.decisions.map((decision) => decision.block), [false, true, false, true]);
  assert.equal(result.ran.length, 2);
  assert.equal(result.decisions[1]?.reason, "Duplicate ShellStart blocked: member 2 (ShellStart) of 4 matches an earlier identical request in this native batch; this member did not run.");
  assert.equal(result.decisions[3]?.reason, "Duplicate SubtasksStart blocked: member 4 (SubtasksStart) of 4 matches an earlier identical request in this native batch; this member did not run.");
  assert.doesNotMatch(result.decisions.map((decision) => decision.reason ?? "").join("\n"), /sleep 30|instructions|acceptanceCriteria/);
});

test("raw submitted identity survives Pi null normalization, mixed batches, and key reordering", async () => {
  const activeFingerprints = new Set<string>();
  const runtime = nativePiHarness({
    shellStart: (fingerprint) => activeFingerprints.has(fingerprint)
      ? { state: "active", identity: "job-raw" }
      : { state: "inactive" },
  });
  const withNull = { command: "sleep 30", label: null };
  const withNullReordered = { label: null, command: "sleep 30" };
  const first = await onlyDecisionBatch(runtime, [
    call("shell-null", "ShellStart", withNull),
    call("shell-null-reordered", "ShellStart", withNullReordered),
    call("mixed-read", "read", { path: "safe.txt" }),
  ]);
  assert.deepEqual(first.decisions.map((decision) => decision.block), [false, true, false]);
  assert.equal(first.toolResults, 2, "preflight-blocked calls produce no extension tool_result");
  const submittedFingerprint = runtime.admittedSubmittedFingerprint("shell-null", "ShellStart");
  assert.equal(submittedFingerprint, toolCallFingerprint("ShellStart", withNull));
  assert.equal(runtime.admittedSubmittedFingerprint("shell-null", "read"), undefined, "tool name is part of the narrow lookup");
  assert.equal(runtime.admittedSubmittedFingerprint("shell-null-reordered", "ShellStart"), undefined, "blocked calls are not admitted");
  assert.notEqual(submittedFingerprint, toolCallFingerprint("ShellStart", { command: "sleep 30" }), "a submitted null remains part of raw identity");

  // Model the execute callback persisting the admitted raw identity on its
  // live job. Pi strips label:null from validated hook/callback params.
  activeFingerprints.add(submittedFingerprint!);
  await onlyDecisionBatch(runtime, [call("gap", "WebFetch", { url: "https://example.test/" })]);
  const activeRepeat = await onlyDecisionBatch(runtime, [call("shell-active-repeat", "ShellStart", withNullReordered)]);
  assert.equal(activeRepeat.decisions[0]?.block, true);
  assert.equal(activeRepeat.decisions[0]?.reason, "Duplicate ShellStart blocked: member 1 (ShellStart) of 1 matches an earlier start with an active job job-raw; this member started no job.");
  assert.equal(activeRepeat.toolResults, 0);

  await onlyDecisionBatch(runtime, [call("second-gap", "WebFetch", { url: "https://example.test/other" })]);
  const absentNull = await onlyDecisionBatch(runtime, [call("shell-null-absent", "ShellStart", { command: "sleep 30" })]);
  assert.equal(absentNull.decisions[0]?.block, false, "omitting the submitted null is distinct even though Pi normalizes both inputs alike");
  assert.notEqual(
    runtime.admittedSubmittedFingerprint("shell-null-absent", "ShellStart"),
    submittedFingerprint,
  );
});

test("SubtasksStart liveness uses the raw submitted fingerprint across an intervening group", async () => {
  const activeFingerprints = new Set<string>();
  const runtime = nativePiHarness({
    subtaskStart: (fingerprint) => activeFingerprints.has(fingerprint)
      ? { state: "active", identity: "exec-raw" }
      : { state: "inactive" },
  });
  const task = { title: "Raw identity", instructions: "Remain active", acceptanceCriteria: ["Finish"] };
  const submitted = { tasks: [task], kind: null };
  const reordered = { kind: null, tasks: [task] };
  const first = await onlyDecisionBatch(runtime, [call("subtask-null", "SubtasksStart", submitted)]);
  assert.equal(first.decisions[0]?.block, false);
  const submittedFingerprint = runtime.admittedSubmittedFingerprint("subtask-null", "SubtasksStart");
  assert.equal(submittedFingerprint, toolCallFingerprint("SubtasksStart", submitted));
  assert.notEqual(submittedFingerprint, toolCallFingerprint("SubtasksStart", { tasks: [task] }));

  activeFingerprints.add(submittedFingerprint!);
  await onlyDecisionBatch(runtime, [call("subtask-gap", "WebFetch", { url: "https://example.test/" })]);
  const duplicate = await onlyDecisionBatch(runtime, [call("subtask-repeat", "SubtasksStart", reordered)]);
  assert.equal(duplicate.decisions[0]?.block, true);
  assert.equal(duplicate.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 matches an earlier identical start with active work in execution exec-raw; this member created no group or tasks.");
  assert.equal(duplicate.toolResults, 0);

  await onlyDecisionBatch(runtime, [call("subtask-gap-2", "WebFetch", { url: "https://example.test/other" })]);
  const distinct = await onlyDecisionBatch(runtime, [call("subtask-null-absent", "SubtasksStart", { tasks: [task] })]);
  assert.equal(distinct.decisions[0]?.block, false, "omitting a submitted null is a distinct identity");
});

test("active ShellStart survives intervening groups; unknown liveness blocks, settling permits a nonadjacent repeat", async () => {
  let shellState: StartLiveness = "inactive";
  const runtime = nativePiHarness({
    shellStart: (fingerprint) => ({ state: shellState, ...(shellState === "active" ? { identity: `job:${fingerprint.slice(0, 6)}` } : {}) }),
  });
  let shellSequence = 0;
  const shell = () => call(`shell-${++shellSequence}`, "ShellStart", { command: "sleep 30", label: "long-job" });
  const started = await dispatchNativeBatch(runtime, [shell()]);
  assert.equal(started.decisions[0]?.block, false);
  shellState = "active";

  await onlyDecisionBatch(runtime, [call("fetch", "WebFetch", { url: "https://example.test/a" })]);
  await onlyDecisionBatch(runtime, [call("edit", "edit", { path: "out.txt", content: "change" })]);
  const activeDuplicate = await onlyDecisionBatch(runtime, [shell()]);
  assert.equal(activeDuplicate.decisions[0]?.block, true);
  assert.match(activeDuplicate.decisions[0]?.reason ?? "", /matches an earlier start with an active job job:/);
  assert.doesNotMatch(activeDuplicate.decisions[0]?.reason ?? "", /ShellStop|ShellList/);

  shellState = "unknown";
  await onlyDecisionBatch(runtime, [call("read-gap", "read", { path: "later.txt" })]);
  const unknown = await onlyDecisionBatch(runtime, [shell()]);
  assert.equal(unknown.decisions[0]?.block, true);
  assert.equal(unknown.decisions[0]?.reason, "Duplicate ShellStart blocked: member 1 (ShellStart) of 1 could not verify whether an identical job is active; this member started no job.");
  shellState = "inactive";
  await onlyDecisionBatch(runtime, [call("settled-gap", "WebFetch", { url: "https://example.test/b" })]);
  const afterSettle = await onlyDecisionBatch(runtime, [shell()]);
  assert.equal(afterSettle.decisions[0]?.block, false);
});

test("active and unknown SubtasksStart liveness blocks across unrelated groups, regardless of start result", async () => {
  let groupState: StartLiveness = "inactive";
  const runtime = nativePiHarness({
    subtaskStart: () => ({ state: groupState, ...(groupState === "active" ? { identity: "exec-known" } : {}) }),
  });
  const start = (id: string, title = "phase") => call(id, "SubtasksStart", {
    tasks: [{ title, instructions: "remain active", acceptanceCriteria: ["complete"] }],
  });
  const first = await dispatchNativeBatch(runtime, [start("start-first")], ["error"]);
  assert.equal(first.decisions[0]?.block, false);
  groupState = "active";
  await onlyDecisionBatch(runtime, [call("web", "WebFetch", { url: "https://example.test/" })]);
  const active = await onlyDecisionBatch(runtime, [start("start-active")]);
  assert.equal(active.decisions[0]?.block, true);
  assert.equal(active.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 matches an earlier identical start with active work in execution exec-known; this member created no group or tasks.");

  groupState = "unknown";
  await onlyDecisionBatch(runtime, [call("patch", "ApplyPatch", { patch: "different" })]);
  const unknown = await onlyDecisionBatch(runtime, [start("start-unknown")]);
  assert.equal(unknown.decisions[0]?.block, true);
  assert.equal(unknown.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 could not verify whether identical work is active; this member created no group or tasks.");
});

test("an eight-task SubtasksStart and distinct starts remain admissible without quantity blocking", async () => {
  const runtime = nativePiHarness({
    subtaskStart: () => ({ state: "inactive" }),
  });
  const eight = {
    tasks: Array.from({ length: 8 }, (_, index) => ({
      title: `independent ${index}`,
      instructions: `task ${index}`,
      acceptanceCriteria: [`done ${index}`],
    })),
  };
  const distinct = {
    tasks: [{ title: "different", instructions: "separate", acceptanceCriteria: ["done"] }],
  };
  const result = await onlyDecisionBatch(runtime, [
    call("eight", "SubtasksStart", eight),
    call("different", "SubtasksStart", distinct),
  ]);
  assert.deepEqual(result.decisions.map((decision) => decision.block), [false, false]);
  assert.equal(result.ran.length, 2);
  assert.ok(toolCallFingerprint("SubtasksStart", eight));
});

test("bash(test)→ApplyPatch(fix)→bash(same test) remains allowed", async () => {
  const runtime = nativePiHarness();
  const testCall = (id: string) => call(id, "bash", { command: "npm run test:run -- --test-name-pattern=target" });
  const first = await onlyDecisionBatch(runtime, [testCall("bash-1")]);
  const patch = await onlyDecisionBatch(runtime, [call("patch", "ApplyPatch", { patch: "fix the test" })]);
  const last = await onlyDecisionBatch(runtime, [testCall("bash-2")]);
  assert.equal(first.decisions[0]?.block, false);
  assert.equal(patch.decisions[0]?.block, false);
  assert.equal(last.decisions[0]?.block, false);
});

test("uncorrelatable native batch blocks every member before execution without echoing arguments", async () => {
  const runtime = nativePiHarness();
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "bad", name: "SubtasksStart" },
        { type: "toolCall", id: "good", name: "read", arguments: { path: "SECRET-PATH" } },
      ],
    },
  });
  const first = await runtime.emit("tool_call", { toolCallId: "bad", toolName: "SubtasksStart", input: { tasks: [] } });
  const second = await runtime.emit("tool_call", { toolCallId: "good", toolName: "read", input: { path: "SECRET-PATH" } });
  const reasons = [...first, ...second].filter((value) => value !== undefined) as Array<{ block: boolean; reason: string }>;
  const feedback = reasons.map((reason) => reason.reason).join("\n");
  assert.equal(reasons.length, 2);
  assert.ok(reasons.every((reason) => reason.block));
  assert.ok(reasons.every((reason) => /all 2 tool calls in this group were blocked before execution/.test(reason.reason)));
  assert.match(feedback, /Offending submission: member 1 \(SubtasksStart\)/);
  assert.doesNotMatch(feedback, /worker usage|SubtasksInspect|SubtasksStart creates/);
  assert.match(feedback, /This blocked member produced no result\./);
  assert.doesNotMatch(feedback, /SECRET-PATH|\"tasks\"/);
});

test("innocent fallback siblings are retryable while the identified offender remains blocked", async () => {
  const runtime = nativePiHarness({ subtaskStart: () => ({ state: "inactive" }) });
  const badInput = { tasks: [{ title: "bad call", instructions: "submitted once", acceptanceCriteria: ["finish"] }] };
  const readInput = { path: "safe.txt" };
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        // Missing identity makes selective preflight impossible, but the exact
        // offending request remains fingerprintable and trackable.
        { type: "toolCall", name: "SubtasksStart", arguments: badInput },
        { type: "toolCall", id: "read-first", name: "read", arguments: readInput },
      ],
    },
  });
  const firstOffender = await runtime.emit("tool_call", { toolCallId: "bad-first", toolName: "SubtasksStart", input: badInput });
  const firstSibling = await runtime.emit("tool_call", { toolCallId: "read-first", toolName: "read", input: readInput });
  assert.ok([...firstOffender, ...firstSibling].every((result) => (result as { block?: boolean } | undefined)?.block === true));

  const next = await dispatchNativeBatch(runtime, [call("read-retry", "read", readInput)]);
  assert.deepEqual(next.decisions.map((decision) => decision.block), [false]);

  // The offender stays blocked when its repeat is consecutive.
  await runtime.emit("message_end", {
    message: { role: "assistant", content: [{ type: "toolCall", name: "SubtasksStart", arguments: badInput }] },
  });
  await runtime.emit("tool_call", { toolCallId: "bad-second", toolName: "SubtasksStart", input: badInput });
  const badRetry = await dispatchNativeBatch(runtime, [call("bad-retry", "SubtasksStart", badInput)]);
  assert.equal(badRetry.decisions[0]?.reason, "Duplicate SubtasksStart blocked: member 1 (SubtasksStart) of 1 follows an identical request that was blocked before execution; this member did not run.");
});

function codemodeCall(id: string, code: string): Call {
  return { id, name: "codemode", input: { code } };
}

test("pending background starts are guarded across independent codemode parents", async () => {
  for (const tool of ["ShellStart", "SubtasksStart"] as const) {
    const runtime = nativePiHarness({
      shellStart: () => ({ state: "inactive" }),
      subtaskStart: () => ({ state: "inactive" }),
    });
    const input = tool === "ShellStart"
      ? { command: "long build step", label: "build" }
      : { tasks: [{ title: "one", instructions: "work", acceptanceCriteria: ["done"] }] };
    const roots = ["pending-a", "pending-b"].map((id) =>
      codemodeCall(id, `/* ${id} */ await tools.${tool}(${JSON.stringify(input)});`),
    );
    await runtime.emit("message_end", {
      message: {
        role: "assistant",
        content: roots.map((root) => ({
          type: "toolCall", id: root.id, name: root.name, arguments: root.input,
        })),
      },
    });
    for (const root of roots) {
      await runtime.emit("tool_execution_start", {
        toolCallId: root.id, toolName: root.name, args: root.input,
      });
      const decisions = await runtime.emit("tool_call", {
        toolCallId: root.id, toolName: root.name, input: root.input,
      });
      assert.equal((decisions[0] as { block?: boolean } | undefined)?.block, undefined);
    }
    // No execute callback/result has published work liveness yet.
    const first = await runtime.emitNestedCall("pending-a", call("pending-a/1", tool, input));
    const second = await runtime.emitNestedCall("pending-b", call("pending-b/1", tool, input));
    assert.deepEqual([first.block, second.block], [false, true], tool);
    assert.equal(runtime.admittedSubmittedFingerprint("pending-b/1", tool), undefined);
    const unrelated = await runtime.emitNestedCall("pending-b", call("pending-b/2", "read", { path: "other.txt" }));
    assert.equal(unrelated.block, false);
  }
});

interface NestedChildSpec {
  call: Call;
  outcome?: AttemptOutcome;
  /** Overrides the parent lineage the child event claims. */
  parentToolCallId?: string;
  /** Runs between the previous child's result and this child's preflight. */
  beforePreflight?: () => void;
}

interface CodemodeRunResult {
  parentBlocked: boolean;
  parentReason?: string;
  siblingDecisions: Array<{ block: boolean; reason?: string }>;
  childDecisions: Array<{ block: boolean; reason?: string }>;
  childResults: Array<Record<string, unknown>>;
}

/** Simulates pi 1.0's codemode seam: a model-issued `codemode` call inside an
 * assistant batch whose script issues nested tool calls through
 * ctx.executeTool(). Model-issued preflights all run before executions; the
 * nested children (each tool_execution_start then tool_call carrying
 * parentToolCallId) run while the parent script executes, the parent settles
 * with its result afterwards, then any sibling model-issued results. */
async function dispatchCodemodeParent(
  runtime: ReturnType<typeof nativePiHarness>,
  options: {
    parent: Call;
    siblings?: Call[];
    siblingOutcomes?: AttemptOutcome[];
    children?: NestedChildSpec[];
    parentOutcome?: AttemptOutcome;
  },
): Promise<CodemodeRunResult> {
  const batch = [options.parent, ...(options.siblings ?? [])];
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: batch.map((entry) => ({
        type: "toolCall",
        id: entry.id,
        name: entry.name,
        arguments: entry.input,
      })),
    },
  });

  // Pi prefights every model-issued member in submission order before any
  // execution: the codemode parent, then the remaining batch members.
  await runtime.emit("tool_execution_start", {
    toolCallId: options.parent.id,
    toolName: options.parent.name,
    args: options.parent.input,
  });
  const parentResults = await runtime.emit("tool_call", {
    toolCallId: options.parent.id,
    toolName: options.parent.name,
    input: options.parent.input,
  });
  const parentDecision = parentResults.find((candidate) => candidate !== undefined) as
    | { block?: boolean; reason?: string }
    | undefined;
  const parentBlocked = parentDecision?.block === true;

  const siblingDecisions: Array<{ block: boolean; reason?: string }> = [];
  for (const sibling of options.siblings ?? []) {
    await runtime.emit("tool_execution_start", { toolCallId: sibling.id, toolName: sibling.name, args: sibling.input });
    const results = await runtime.emit("tool_call", { toolCallId: sibling.id, toolName: sibling.name, input: sibling.input });
    const decision = results.find((candidate) => candidate !== undefined) as { block?: boolean; reason?: string } | undefined;
    siblingDecisions.push({ block: decision?.block === true, ...(decision?.reason ? { reason: decision.reason } : {}) });
  }

  const childDecisions: Array<{ block: boolean; reason?: string }> = [];
  const childResults: Array<Record<string, unknown>> = [];
  for (const child of options.children ?? []) {
    child.beforePreflight?.();
    const decision = await runtime.emitNestedCall(child.parentToolCallId ?? options.parent.id, child.call);
    childDecisions.push(decision);
    if (decision.block) continue;
    const outcome = child.outcome ?? "success";
    if (composePolicyRefusal(runtime, child.call, outcome)) continue;
    childResults.push(await runtime.emitNestedToolResult(child.parentToolCallId ?? options.parent.id, child.call, outcome));
  }

  if (!parentBlocked) {
    const outcome = options.parentOutcome ?? "success";
    if (outcome !== "policy-blocked") {
      if (outcome === "returned-error") runtime.observeReturnedError(options.parent.id, options.parent.name);
      await runtime.emitToolResult({
        type: "tool_result",
        toolCallId: options.parent.id,
        toolName: options.parent.name,
        input: options.parent.input,
        content: [{ type: "text", text: outcome === "success" ? "Script completed" : "Error: script failed" }],
        details: {},
        ...(outcome === "unknown" ? {} : { isError: outcome === "error" }),
      });
    }
  }

  for (const [index, sibling] of (options.siblings ?? []).entries()) {
    if (siblingDecisions[index]?.block) continue;
    const outcome = options.siblingOutcomes?.[index] ?? "success";
    if (outcome === "policy-blocked") continue;
    if (outcome === "returned-error") runtime.observeReturnedError(sibling.id, sibling.name);
    await runtime.emitToolResult({
      type: "tool_result",
      toolCallId: sibling.id,
      toolName: sibling.name,
      input: sibling.input,
      content: [{ type: "text", text: outcome === "success" ? "completed" : "Error: operation did not complete" }],
      details: outcome === "returned-error" ? { diagnostic: "the extension returned a structured error" } : {},
      ...(outcome === "unknown" ? {} : { isError: outcome === "error" }),
    });
  }

  return {
    parentBlocked,
    ...(parentDecision?.reason ? { parentReason: parentDecision.reason } : {}),
    siblingDecisions,
    childDecisions,
    childResults,
  };
}

test("admitted codemode scripts correlate nested calls and keep per-id evidence scoped to the batch", async () => {
  const runtime = nativePiHarness();
  const scriptInput = "const a = await tools.read({ path: 'a.txt' }); const b = await tools.grep({ pattern: 'needle' });";
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-1", scriptInput),
    siblings: [call("sibling-read", "read", { path: "sibling.txt" })],
    children: [
      { call: call("cm-1/1", "read", { path: "a.txt" }) },
      { call: call("cm-1/2", "grep", { pattern: "needle" }) },
    ],
  });
  assert.equal(result.parentBlocked, false);
  assert.deepEqual(result.siblingDecisions.map((decision) => decision.block), [false]);
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false]);
  assert.deepEqual(runtime.admittedSubmittedFingerprint("cm-1/1", "read"), toolCallFingerprint("read", { path: "a.txt" }), "admitted nested calls resolve their own-tool style identity");
  assert.deepEqual(runtime.admittedSubmittedFingerprint("cm-1/2", "grep"), toolCallFingerprint("grep", { pattern: "needle" }));
  assert.equal(runtime.admittedSubmittedFingerprint("cm-1/1", "grep"), undefined, "tool name is part of the narrow nested lookup");
  assert.equal(runtime.admittedSubmittedFingerprint("cm-1/0", "read"), undefined);
  assert.deepEqual(runtime.admittedSubmittedFingerprint("cm-1", "codemode"), toolCallFingerprint("codemode", { code: scriptInput }));

  // The next assistant batch works normally, and nested evidence never earns
  // model-issued repeat blocking because the model never saw nested results.
  const next = await onlyDecisionBatch(runtime, [call("model-read", "read", { path: "a.txt" })]);
  assert.deepEqual(next.decisions.map((decision) => decision.block), [false]);
  assert.equal(runtime.admittedSubmittedFingerprint("cm-1/1", "read"), undefined, "nested evidence is dropped with the batch that owned it");
});

test("nested calls without a live admitted codemode parent are blocked narrowly", async () => {
  const runtime = nativePiHarness();
  const script = "await tools.read({ path: 'orphan.txt' });";
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-2", script),
    siblings: [call("sibling-read", "read", { path: "kept.txt" })],
    children: [
      { call: call("unknown-tool-parent", "read", { path: "orphan.txt" }), parentToolCallId: "never-seen" },
      { call: call("sibling-read/1", "read", { path: "same.txt" }), parentToolCallId: "sibling-read" },
    ],
  });
  assert.equal(result.parentBlocked, false);
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [true, true]);
  assert.equal(
    result.childDecisions[0]?.reason,
    "Nested call blocked before execution: its parent tool call \"never-seen\" is not a live admitted codemode call in this assistant batch; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );
  assert.equal(
    result.childDecisions[1]?.reason,
    "Nested call blocked before execution: its parent tool call \"sibling-read\" is not a live admitted codemode call in this assistant batch; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );
  assert.deepEqual(result.childResults, [], "no nested orphan produced a tool result");
});

test("nested failures do not poison the remaining model-issued batch members", async () => {
  const runtime = nativePiHarness();
  // Sequential pi execution order: the codemode member prefights and runs
  // first; its script's rejected child must not block the next member.
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "cm-2b", name: "codemode", arguments: { code: "await tools.read({ path: 'x' })" } },
        { type: "toolCall", id: "sib-bash", name: "bash", arguments: { command: "git status" } },
      ],
    },
  });
  await runtime.emit("tool_execution_start", { toolCallId: "cm-2b", toolName: "codemode", args: { code: "await tools.read({ path: 'x' })" } });
  const parentPreflight = await runtime.emit("tool_call", { toolCallId: "cm-2b", toolName: "codemode", input: { code: "await tools.read({ path: 'x' })" } });
  assert.equal((parentPreflight[0] as { block?: boolean } | undefined)?.block, undefined);

  const orphan = await runtime.emitNestedCall("never-seen", call("orphan-x", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(orphan.block, true);

  await runtime.emit("tool_execution_start", { toolCallId: "sib-bash", toolName: "bash", args: { command: "git status" } });
  const siblingPreflight = await runtime.emit("tool_call", { toolCallId: "sib-bash", toolName: "bash", input: { command: "git status" } });
  assert.equal((siblingPreflight[0] as { block?: boolean } | undefined)?.block, undefined, "an unrelated model-issued member stays admitted after a nested correlation failure");

  await runtime.emitToolResult({
    type: "tool_result",
    toolCallId: "sib-bash",
    input: { command: "git status" },
    error: undefined,
    toolName: "bash",
    content: [{ type: "text", text: "clean" }],
    details: {},
    isError: false,
  });
  const next = await onlyDecisionBatch(runtime, [call("later-read", "read", { path: "later.txt" })]);
  assert.deepEqual(next.decisions.map((decision) => decision.block), [false]);
});

test("nested children of blocked parents are rejected while the live parent's sibling batch stays clean", async () => {
  const runtime = nativePiHarness();
  const script = "await tools.read({ path: 'x.txt' });";
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-3a", script),
    siblings: [codemodeCall("cm-3b", script)],
    children: [{ call: call("cm-3b/1", "read", { path: "x.txt" }), parentToolCallId: "cm-3b" }],
  });
  assert.deepEqual(result.siblingDecisions.map((decision) => decision.block), [true], "the identical codemode submission itself stays blocked");
  assert.equal(result.parentBlocked, false);
  assert.equal(result.childDecisions[0]?.block, true);
  assert.equal(
    result.childDecisions[0]?.reason,
    "Nested call blocked before execution: its parent tool call \"cm-3b\" was blocked before execution, so no script can issue further calls under it; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );
});

test("a settled codemode parent admits no further nested calls", async () => {
  const runtime = nativePiHarness();
  const parent = codemodeCall("cm-4", "await tools.read({ path: 'a.txt' });");
  const result = await dispatchCodemodeParent(runtime, {
    parent,
    children: [{ call: call("cm-4/1", "read", { path: "a.txt" }) }],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false]);

  const late = await runtime.emitNestedCall("cm-4", call("cm-4/2", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(late.block, true);
  assert.equal(
    late.reason,
    "Nested call blocked before execution: its parent tool call \"cm-4\" already returned a result, so no script can issue further calls under it; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );

  const next = await onlyDecisionBatch(runtime, [call("fresh-read", "read", { path: "z.txt" })]);
  assert.deepEqual(next.decisions.map((decision) => decision.block), [false]);
});

test("a codemode parent in the previous batch is no longer a live lineage root", async () => {
  const runtime = nativePiHarness();
  await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-5-stale", "old script"),
    children: [{ call: call("cm-5-stale/1", "read", { path: "stale.txt" }) }],
  });
  const batch = await onlyDecisionBatch(runtime, [call("later-read", "read", { path: "later.txt" })]);
  assert.deepEqual(batch.decisions.map((decision) => decision.block), [false]);

  const stale = await runtime.emitNestedCall("cm-5-stale", call("cm-5-stale/2", "read", { path: "stale.txt" }), { skipStart: true });
  assert.equal(stale.block, true);
  assert.equal(
    stale.reason,
    "Nested call blocked before execution: its parent tool call \"cm-5-stale\" is not a live admitted codemode call in this assistant batch; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );
  assert.equal(runtime.admittedSubmittedFingerprint("cm-5-stale/2", "read"), undefined);
});

test("nested events before any assistant batch fail closed without poisoning the next batch", async () => {
  const runtime = nativePiHarness();
  const orphan = await runtime.emitNestedCall("phantom", call("phantom/1", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(orphan.block, true);
  const batch = await onlyDecisionBatch(runtime, [call("fresh-read", "read", { path: "b.txt" })]);
  assert.deepEqual(batch.decisions.map((decision) => decision.block), [false]);
});
test("nested calls with an unsafe id shape or unusable identity are rejected narrowly", async () => {
  const runtime = nativePiHarness();
  const script = "await tools.read({ path: 'a.txt' });";
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "cm-6", name: "codemode", arguments: { code: script } }],
    },
  });
  await runtime.emit("tool_execution_start", { toolCallId: "cm-6", toolName: "codemode", args: { code: script } });
  const parentPreflight = await runtime.emit("tool_call", { toolCallId: "cm-6", toolName: "codemode", input: { code: script } });
  assert.equal((parentPreflight[0] as { block?: boolean } | undefined)?.block, undefined);

  const bogusId = await runtime.emitNestedCall("cm-6", call("unrelated-id", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(bogusId.block, true);
  assert.equal(
    bogusId.reason,
    "Nested call blocked before execution: this nested read call's call id does not follow pi's parent-assigned \"<parent tool call id>/<n>\" shape, so it could not be safely correlated; the nested call did not run. Unrelated model-issued tool calls are unaffected.",
  );

  const zeroSuffix = await runtime.emitNestedCall("cm-6", call("cm-6/0", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(zeroSuffix.block, true);

  const unusable = await runtime.emit("tool_call", {
    toolCallId: "cm-6/1",
    toolName: "read",
    input: { path: new Date(0) },
    parentToolCallId: "cm-6",
  });
  const unusableDecision = (unusable[0] as { block?: boolean; reason?: string } | undefined) ?? {};
  assert.equal(unusableDecision.block, true);
  assert.equal(
    unusableDecision.reason,
    "Nested call blocked before execution: this nested read call's tool name or arguments could not be reduced to a stable comparable identity; the nested call did not run. Unrelated model-issued tool calls are unaffected.",
  );

  // A later model-issued batch member still works: nested rejections stay scoped.
  const next = await onlyDecisionBatch(runtime, [call("fresh-read", "read", { path: "b.txt" })]);
  assert.deepEqual(next.decisions.map((decision) => decision.block), [false]);
});

test("an admitted nested id cannot be considered again and never collides with an assistant member id", async () => {
  const runtime = nativePiHarness();
  // The model itself submitted a direct member whose id happens to look like
  // pi's parent-assigned child shape for the codemode call in the same batch.
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "cm-7", name: "codemode", arguments: { code: "await tools.read({ path: 'a.txt' })" } },
        { type: "toolCall", id: "cm-7/1", name: "read", arguments: { path: "model-issued.txt" } },
      ],
    },
  });
  for (const id of ["cm-7", "cm-7/1"]) {
    await runtime.emit("tool_execution_start", { toolCallId: id, toolName: id === "cm-7" ? "codemode" : "read" });
  }
  const parentDecision = await runtime.emit("tool_call", { toolCallId: "cm-7", toolName: "codemode", input: { code: "await tools.read({ path: 'a.txt' })" } });
  assert.equal((parentDecision[0] as { block?: boolean } | undefined)?.block, undefined);
  const memberDecision = await runtime.emit("tool_call", { toolCallId: "cm-7/1", toolName: "read", input: { path: "model-issued.txt" } });
  assert.equal((memberDecision[0] as { block?: boolean } | undefined)?.block, undefined);

  const repeated = await runtime.emitNestedCall("cm-7", call("cm-7/1", "read", { path: "model-issued.txt" }), { skipStart: true });
  assert.equal(repeated.block, true);
  assert.equal(
    repeated.reason,
    "Nested call blocked before execution: this nested read call's call id is already tracked as another tool call; the nested call did not run. Unrelated model-issued tool calls are unaffected.",
  );

  // A distinct first nested call of the parent is admitted normally.
  const firstRealChild = await runtime.emitNestedCall("cm-7", call("cm-7/2", "read", { path: "script.txt" }), { skipStart: true });
  assert.equal(firstRealChild.block, false);
  const repeatedRealChild = await runtime.emitNestedCall("cm-7", call("cm-7/2", "read", { path: "script.txt" }), { skipStart: true });
  assert.equal(repeatedRealChild.block, true);
});

test("script-scoped duplicates and parallel in-flight repeats read distinctly but stay blocked", async () => {
  const runtime = nativePiHarness();
  const script = "const a = await tools.read({ path: 'a.txt' }); tools.read({ path: 'a.txt' });";
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-8", script),
    children: [
      { call: call("cm-8/1", "read", { path: "a.txt" }) },
      { call: call("cm-8/2", "read", { path: "a.txt" }) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, true]);
  assert.equal(
    result.childDecisions[1]?.reason,
    "Duplicate read blocked: nested call 2 (read) in this codemode script matches an earlier identical request in this script; this call did not run. Use the returned result.",
  );
  assert.deepEqual(result.childResults.length, 1, "the blocked duplicate produced no result");

  // A parallel Promise.all() duplicate: the earlier sibling is still running,
  // so no result was observed when the repeat prefighted.
  const parallelRuntime = nativePiHarness();
  await parallelRuntime.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "cm-8p", name: "codemode", arguments: { code: script } }],
    },
  });
  await parallelRuntime.emit("tool_execution_start", { toolCallId: "cm-8p", toolName: "codemode", args: { code: script } });
  await parallelRuntime.emit("tool_call", { toolCallId: "cm-8p", toolName: "codemode", input: { code: script } });
  await parallelRuntime.emitNestedCall("cm-8p", call("cm-8p/1", "read", { path: "a.txt" }), { skipStart: true });
  const inFlight = await parallelRuntime.emitNestedCall("cm-8p", call("cm-8p/2", "read", { path: "a.txt" }), { skipStart: true });
  assert.equal(inFlight.block, true);
  assert.equal(
    inFlight.reason,
    "Duplicate read blocked: nested call 2 (read) in this codemode script matches an adjacent request whose execution outcome was not observed; this call did not run. This blocked member produced no result.",
  );
});

test("observed nested failures earn exactly one identical retry inside the script", async () => {
  const runtime = nativePiHarness();
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-9", "const a = await tools.read({ path: 'a.txt' }); await tools.read({ path: 'a.txt' }); await tools.read({ path: 'a.txt' });"),
    children: [
      { call: call("cm-9/1", "read", { path: "a.txt" }), outcome: "error" },
      { call: call("cm-9/2", "read", { path: "a.txt" }), outcome: "error" },
      { call: call("cm-9/3", "read", { path: "a.txt" }) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, true]);
  assert.equal(
    result.childDecisions[2]?.reason,
    "Duplicate read blocked after repeated failures: nested call 3 (read) in this codemode script follows two identical executions that failed; this call did not run. Use the returned result.",
  );
});

test("nested lineages root at the current assistant batch's codemode call and stay live-scoped", async () => {
  const runtime = nativePiHarness();
  const script = "const wrapper = await tools.proxy({ target: 'inner.txt' });";
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "cm-10", name: "codemode", arguments: { code: script } }],
    },
  });
  await runtime.emit("tool_execution_start", { toolCallId: "cm-10", toolName: "codemode", args: { code: script } });
  const parentPreflight = await runtime.emit("tool_call", { toolCallId: "cm-10", toolName: "codemode", input: { code: script } });
  assert.equal((parentPreflight[0] as { block?: boolean } | undefined)?.block, undefined);

  // A nested tool that itself calls tools roots its own calls in the same
  // codemode lineage.
  const wrapper = await runtime.emitNestedCall("cm-10", call("cm-10/1", "proxy", { target: "inner.txt" }));
  assert.equal(wrapper.block, false);
  const grandchild = await runtime.emitNestedCall("cm-10/1", call("cm-10/1/1", "read", { path: "inner.txt" }), { skipStart: true });
  assert.equal(grandchild.block, false);

  // A wrapper whose execution was never observed cannot parent calls.
  const wrapperNoStart = await runtime.emitNestedCall("cm-10", call("cm-10/2", "proxy", { target: "other.txt" }), { skipStart: true });
  assert.equal(wrapperNoStart.block, false);
  const orphanGrandchild = await runtime.emitNestedCall("cm-10/2", call("cm-10/2/1", "read", { path: "other.txt" }), { skipStart: true });
  assert.equal(orphanGrandchild.block, true);
  assert.equal(
    orphanGrandchild.reason,
    "Nested call blocked before execution: its parent tool call \"cm-10/2\" is not a live admitted codemode call in this assistant batch; this nested read call did not run. Unrelated model-issued tool calls are unaffected.",
  );

  // A settled intermediate parent admits no further calls under it.
  await runtime.emitNestedToolResult("cm-10", call("cm-10/1", "proxy", { target: "inner.txt" }), "success");
  const settledGrandchild = await runtime.emitNestedCall("cm-10/1", call("cm-10/1/2", "read", { path: "inner.txt" }), { skipStart: true });
  assert.equal(settledGrandchild.block, true);
  assert.match(settledGrandchild.reason ?? "", /already returned a result/);

  // The root lineage is still live: its own calls stay admitted.
  const laterChild = await runtime.emitNestedCall("cm-10", call("cm-10/3", "read", { path: "different.txt" }), { skipStart: true });
  assert.equal(laterChild.block, false);
});

test("deep parent-linked lineage admits past any fixed ceiling while deep unrooted and settled claims stay blocked", async () => {
  const runtime = nativePiHarness();
  const rootId = "cm-deep";
  const script = "const probe = await tools.read({ path: 'level-1.txt' });";
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: rootId, name: "codemode", arguments: { code: script } }],
    },
  });
  await runtime.emit("tool_execution_start", { toolCallId: rootId, toolName: "codemode", args: { code: script } });
  const parentPreflight = await runtime.emit("tool_call", { toolCallId: rootId, toolName: "codemode", input: { code: script } });
  assert.equal((parentPreflight[0] as { block?: boolean } | undefined)?.block, undefined);

  // One past the prior 64-step walk ceiling: each level parents the next
  // while it stays admitted, started, and unsettled, so admission must
  // follow recorded live evidence instead of a fixed depth budget.
  const depth = 70;
  let prefix = rootId;
  for (let level = 1; level <= depth; level += 1) {
    const id = `${prefix}/1`;
    const decision = await runtime.emitNestedCall(prefix, call(id, "read", { path: `level-${level}.txt` }));
    assert.equal(decision.block, false, `deep lineage level ${level} admits while its recorded parents stay live`);
    prefix = id;
  }
  const deepestId = prefix;
  assert.equal(
    runtime.admittedSubmittedFingerprint(deepestId, "read"),
    toolCallFingerprint("read", { path: `level-${depth}.txt` }),
  );

  // Depth is not an admission criterion: a deep id whose claimed parent was
  // never observed still rejects as unrooted.
  const unrootedDeep = await runtime.emitNestedCall(`${deepestId}/1`, call(`${deepestId}/1/1`, "read", { path: "unrooted.txt" }), { skipStart: true });
  assert.equal(unrootedDeep.block, true);
  assert.match(
    unrootedDeep.reason ?? "",
    /is not a live admitted codemode call in this assistant batch/,
  );
  assert.equal(runtime.admittedSubmittedFingerprint(`${deepestId}/1/1`, "read"), undefined);

  // A settled parent deep inside the chain rejects further children.
  const settledLevel = 3;
  const settledPrefix = `${rootId}${"/1".repeat(settledLevel)}`;
  await runtime.emitNestedToolResult(settledPrefix, call(settledPrefix, "read", { path: `level-${settledLevel}.txt` }), "success");
  const underSettled = await runtime.emitNestedCall(settledPrefix, call(`${settledPrefix}/1`, "read", { path: "under-settled.txt" }), { skipStart: true });
  assert.equal(underSettled.block, true);
  assert.match(underSettled.reason ?? "", /already returned a result/);

  // The settled intermediate only prunes its own subtree; the root lineage
  // is still live and admits fresh calls of its own.
  const laterChild = await runtime.emitNestedCall(rootId, call(`${rootId}/2`, "read", { path: "different.txt" }), { skipStart: true });
  assert.equal(laterChild.block, false);
});

test("parallel scripts correlate their nested calls independently", async () => {
  const runtime = nativePiHarness();
  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "cm-11a", name: "codemode", arguments: { code: "script a" } },
        { type: "toolCall", id: "cm-11b", name: "codemode", arguments: { code: "script b" } },
        { type: "toolCall", id: "cm-11-witness", name: "ls", arguments: { path: "." } },
      ],
    },
  });
  for (const [id, name] of [["cm-11a", "codemode"], ["cm-11b", "codemode"], ["cm-11-witness", "ls"]] as const) {
    await runtime.emit("tool_execution_start", { toolCallId: id, toolName: name });
  }
  for (const id of ["cm-11a", "cm-11b", "cm-11-witness"]) {
    const results = await runtime.emit("tool_call", {
      toolCallId: id,
      toolName: id === "cm-11-witness" ? "ls" : "codemode",
      ...(id === "cm-11-witness" ? { input: { path: "." } } : {}),
    });
    assert.equal((results[0] as { block?: boolean } | undefined)?.block, undefined);
  }

  const firstScriptChild = await runtime.emitNestedCall("cm-11a", call("cm-11a/1", "read", { path: "shared.txt" }), { skipStart: true });
  assert.equal(firstScriptChild.block, false);
  const secondScriptChild = await runtime.emitNestedCall("cm-11b", call("cm-11b/1", "read", { path: "shared.txt" }), { skipStart: true });
  assert.equal(secondScriptChild.block, false, "identical nested calls from independent scripts are independently correlated");

  const firstScriptRepeat = await runtime.emitNestedCall("cm-11a", call("cm-11a/2", "read", { path: "shared.txt" }), { skipStart: true });
  assert.equal(firstScriptRepeat.block, true);
  const secondScriptRepeat = await runtime.emitNestedCall("cm-11b", call("cm-11b/2", "read", { path: "shared.txt" }), { skipStart: true });
  assert.equal(secondScriptRepeat.block, true);
});

test("nested own-tool starts resolve admitted fingerprints and keep active-job blocking", async () => {
  const activeFingerprints = new Set<string>();
  const runtime = nativePiHarness({
    shellStart: (fingerprint) => activeFingerprints.has(fingerprint)
      ? { state: "active", identity: "job-nested" }
      : { state: "inactive" },
  });
  const shellInput = { command: "sleep 30", label: "worker" };
  const shell = (id: string) => call(id, "ShellStart", shellInput);
  const script = "await tools.ShellStart({ command: 'sleep 30', label: 'worker' }); tools.ShellStart(repeat);";
  const first = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-12", script),
    children: [{ call: shell("cm-12/1") }, { call: shell("cm-12/2") }],
  });
  assert.deepEqual(first.childDecisions.map((decision) => decision.block), [false, true]);
  const submitted = runtime.admittedSubmittedFingerprint("cm-12/1", "ShellStart");
  assert.deepEqual(submitted, toolCallFingerprint("ShellStart", shellInput), "the execute wrapper resolves the nested admitted identity");
  assert.equal(first.childDecisions[1]?.reason, "Duplicate ShellStart blocked: nested call 2 (ShellStart) in this codemode script matches an earlier identical request in this script; this call did not run.");

  // The wrapper persists the admitted fingerprint on the live job; a second
  // script repeating the identical start stays blocked through liveness.
  activeFingerprints.add(submitted!);
  const second = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-13", "different script; await tools.ShellStart(same args);"),
    children: [{ call: shell("cm-13/1") }],
  });
  assert.equal(second.childDecisions[0]?.block, true);
  assert.equal(
    second.childDecisions[0]?.reason,
    "Duplicate ShellStart blocked: nested call 1 (ShellStart) in this codemode script matches an earlier identical start with an active job job-nested; this call started no job.",
  );
});

test("nested own-tool structured errors are normalized and earn one retry", async () => {
  const runtime = nativePiHarness();
  const logInput = { id: "missing" };
  const script = "await tools.ShellLog({ id: 'missing' }); tools.ShellLog(again); tools.ShellLog(again);";
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-14", script),
    children: [
      { call: call("cm-14/1", "ShellLog", logInput), outcome: "returned-error" },
      { call: call("cm-14/2", "ShellLog", logInput), outcome: "error" },
      { call: call("cm-14/3", "ShellLog", logInput) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, true]);
  assert.equal(result.childResults[0]?.isError, true, "the wrapper's structured error is normalized into pi's nested result");
  assert.deepEqual(result.childResults[0]?.details, { diagnostic: "the extension returned a structured error" });
  assert.equal(result.childResults[1]?.isError, true);
  assert.equal(
    result.childDecisions[2]?.reason,
    "Duplicate ShellLog blocked after repeated failures: nested call 3 (ShellLog) in this codemode script follows two identical executions that failed; this call did not run. Use the evidence already available.",
  );
});
test("nested retries after observed start errors still respect background-start liveness", async () => {
  const shellInput = { command: "long build step", label: "build" };
  const subtaskInput = { tasks: [{ title: "one", instructions: "work", acceptanceCriteria: ["done"] }] };
  for (const tool of ["ShellStart", "SubtasksStart"] as const) {
    for (const targetState of ["active", "unknown"] as const) {
      const livenessInput = tool === "ShellStart" ? shellInput : subtaskInput;
      const state = { value: "inactive" as StartLiveness };
      const runtime = nativePiHarness({
        ...(tool === "ShellStart"
          ? { shellStart: () => ({ state: state.value, ...(targetState === "active" ? { identity: `job-${targetState}` } : {}) }) }
          : { subtaskStart: () => ({ state: state.value, ...(targetState === "active" ? { identity: `exec-${targetState}` } : {}) }) }),
      });
      const parentId = `cm-${tool}-${targetState}`;
      const result = await dispatchCodemodeParent(runtime, {
        parent: codemodeCall(parentId, `await tools.${tool}(retry attempt);`),
        children: [
          { call: call(`${parentId}/1`, tool, livenessInput), outcome: "error" },
          { call: call(`${parentId}/2`, tool, livenessInput), beforePreflight: () => { state.value = targetState; } },
        ],
      });
      const nestedLocation = (position: number, tool: string): string => `nested call ${position} (${tool}) in this codemode script`;
      assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, true], `${tool} retry with ${targetState} liveness`);
      assert.equal(
        result.childDecisions[1]?.reason,
        tool === "ShellStart" && targetState === "active"
          ? `Duplicate ShellStart blocked: ${nestedLocation(2, "ShellStart")} matches an earlier identical start with an active job job-active; this call started no job.`
          : tool === "ShellStart"
            ? `Duplicate ShellStart blocked: ${nestedLocation(2, "ShellStart")} could not verify whether an identical job is active; this call started no job.`
            : targetState === "active"
              ? `Duplicate SubtasksStart blocked: ${nestedLocation(2, "SubtasksStart")} matches an earlier identical start with active work in execution exec-active; this call created no group or tasks.`
              : `Duplicate SubtasksStart blocked: ${nestedLocation(2, "SubtasksStart")} could not verify whether identical work is active; this call created no group or tasks.`,
      );
    }
  }
});

test("an inactive liveness status still permits exactly one nested retry of a failed start", async () => {
  for (const tool of ["ShellStart", "SubtasksStart"] as const) {
    const livenessInput = tool === "ShellStart"
      ? { command: "long build step", label: "build" }
      : { tasks: [{ title: "one", instructions: "work", acceptanceCriteria: ["done"] }] };
    const runtime = nativePiHarness({
      ...(tool === "ShellStart"
        ? { shellStart: () => ({ state: "inactive" }) }
        : { subtaskStart: () => ({ state: "inactive" }) }),
    });
    const parentId = `cm-${tool}-retry-ok`;
    const result = await dispatchCodemodeParent(runtime, {
      parent: codemodeCall(parentId, `await tools.${tool}(retry attempt);`),
      children: [
        { call: call(`${parentId}/1`, tool, livenessInput), outcome: "error" },
        { call: call(`${parentId}/2`, tool, livenessInput), outcome: "error" },
        { call: call(`${parentId}/3`, tool, livenessInput) },
      ],
    });
    assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, true], `${tool} one retry under inactive liveness`);
    assert.equal(
      result.childDecisions[2]?.reason,
      `Duplicate ${tool} blocked after repeated failures: nested call 3 (${tool}) in this codemode script follows two identical executions that failed; this call did not run.`,
    );
  }
});

/**
 * Issue #557: a CONFIRMED pre-execution auditor timeout means the proposed
 * operation never started, so it must not spend the tool's repeated-use
 * allowance. Every case below runs the composed seam the entrypoint uses —
 * preflight admits the call, then the protection authority refuses it and the
 * refusal is recorded on this guard's own record — and asserts counts and exact
 * block reasons, not just substrings.
 */
test("a pre-execution audit timeout leaves the identical adjacent retry admissible for a fresh audit", async () => {
  const runtime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "run the bounded synthetic probe" });
  const timedOut = await dispatchNativeBatch(runtime, [a("timeout-1")], ["policy-timeout"]);
  assert.deepEqual(timedOut.decisions.map((decision) => decision.block), [false], "the guard admitted the call before the audit");
  assert.equal(timedOut.ran.length, 0, "a timed-out audit dispatches nothing");
  assert.equal(timedOut.toolResults, 0, "no tool result is invented for the timed-out call");

  const retry = await dispatchNativeBatch(runtime, [a("retry-1")], ["success"]);
  assert.deepEqual(retry.decisions.map((decision) => decision.block), [false], "the identical retry is admitted for a fresh audit");
  assert.equal(retry.ran.length, 1, "the retry runs exactly once");

  const third = await onlyDecisionBatch(runtime, [a("third-1")]);
  assert.deepEqual(third.decisions.map((decision) => decision.block), [true], "the executed call still earns duplicate protection");
  assert.equal(
    third.decisions[0]?.reason,
    "Duplicate bash blocked: member 1 (bash) of 1 matches an identical request in the immediately preceding native tool group; this member did not run. Review any existing command result and the current workspace state.",
  );
});

test("repeated pre-execution audit timeouts never exhaust the allowance and the first passing audit executes once", async () => {
  const runtime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "run the same bounded probe again" });
  let executed = 0;
  for (const id of ["timeout-a", "timeout-b", "timeout-c"]) {
    const attempt = await dispatchNativeBatch(runtime, [a(id)], ["policy-timeout"]);
    assert.deepEqual(attempt.decisions.map((decision) => decision.block), [false], `${id} stays admissible through its own audit`);
    executed += attempt.ran.length;
  }
  assert.equal(executed, 0, "three timed-out audits executed nothing");
  const passing = await dispatchNativeBatch(runtime, [a("passing")], ["success"]);
  assert.deepEqual(passing.decisions.map((decision) => decision.block), [false], "a later passing audit still dispatches once");
  assert.equal(passing.ran.length, 1);
  const after = await onlyDecisionBatch(runtime, [a("after")]);
  assert.deepEqual(after.decisions.map((decision) => decision.block), [true], "the real execution is still protected");
});

test("a pre-execution audit timeout releases the same-batch reservation while a refusal keeps it", async () => {
  const timedOut = await dispatchNativeBatch(
    nativePiHarness(),
    [call("same-1", "bash", { command: "probe once" }), call("same-2", "bash", { command: "probe once" })],
    ["policy-timeout", "success"],
    { refuseDuringPreflight: true },
  );
  assert.deepEqual(timedOut.decisions.map((decision) => decision.block), [false, false], "the second member is re-audited, not duplicate-blocked");
  assert.equal(timedOut.ran.length, 1, "exactly one member of the batch actually ran");
  assert.equal(timedOut.toolResults, 1);

  const refused = await dispatchNativeBatch(
    nativePiHarness(),
    [call("refused-1", "bash", { command: "probe once" }), call("refused-2", "bash", { command: "probe once" })],
    ["policy-refusal", "success"],
    { refuseDuringPreflight: true },
  );
  assert.deepEqual(refused.decisions.map((decision) => decision.block), [false, true], "a genuine refusal still blocks the same-batch duplicate");
  assert.equal(
    refused.decisions[1]?.reason,
    "Duplicate bash blocked: member 2 (bash) of 2 matches an earlier identical request in this native batch; this member did not run. Review any existing command result and the current workspace state.",
  );
  assert.equal(refused.ran.length, 0);
});

test("an audit timeout inside a retry chain still blocks after two actual failures", async () => {
  const runtime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "run the failing synthetic command" });
  const first = await dispatchNativeBatch(runtime, [a("failed-1")], ["error"]);
  assert.equal(first.ran.length, 1, "the first attempt really executed and failed");
  const timedOutRetry = await dispatchNativeBatch(runtime, [a("retry-timeout")], ["policy-timeout"]);
  assert.deepEqual(timedOutRetry.decisions.map((decision) => decision.block), [false], "the granted retry is re-audited after its timeout");
  assert.equal(timedOutRetry.ran.length, 0, "the timed-out retry executed nothing");
  const second = await dispatchNativeBatch(runtime, [a("failed-2")], ["error"]);
  assert.deepEqual(second.decisions.map((decision) => decision.block), [false], "the timeout did not consume the single retry");
  assert.equal(second.ran.length, 1, "the retry lineage survived, so this is the second real failure");
  const third = await onlyDecisionBatch(runtime, [a("failed-3")]);
  assert.deepEqual(third.decisions.map((decision) => decision.block), [true], "two actual failures still exhaust the allowance");
  assert.equal(
    third.decisions[0]?.reason,
    "Duplicate bash blocked after repeated failures: member 1 (bash) of 1 follows two identical executions that failed; this member did not run. Review any existing command result and the current workspace state.",
  );
});

test("a genuine audit refusal still consumes the adjacent duplicate allowance", async () => {
  const runtime = nativePiHarness();
  const a = (id: string) => call(id, "bash", { command: "propose the denied command" });
  const denied = await dispatchNativeBatch(runtime, [a("denied-1")], ["policy-refusal"]);
  assert.deepEqual(denied.decisions.map((decision) => decision.block), [false]);
  assert.equal(denied.ran.length, 0);
  const retry = await dispatchNativeBatch(runtime, [a("denied-2")], ["success"]);
  assert.deepEqual(retry.decisions.map((decision) => decision.block), [true], "a denial before execution still blocks an adjacent repeat");
  assert.equal(
    retry.decisions[0]?.reason,
    "Duplicate bash blocked: member 1 (bash) of 1 follows an identical request that was blocked before execution; this member did not run. Review any existing command result and the current workspace state.",
  );
});

test("a same-batch timeout followed by a genuine refusal still blocks the next identical proposal", async () => {
  for (const refusalOutcome of ["policy-refusal", "policy-malformed"] as const) {
    const runtime = nativePiHarness();
    const probe = { command: "probe once then refuse" };
    const batch = await dispatchNativeBatch(
      runtime,
      [call("mix-1", "bash", probe), call("mix-2", "bash", probe)],
      ["policy-timeout", refusalOutcome],
      { refuseDuringPreflight: true },
    );
    assert.deepEqual(batch.decisions.map((decision) => decision.block), [false, false], `${refusalOutcome}: both members reached their own audit`);
    assert.equal(batch.ran.length, 0, `${refusalOutcome}: nothing executed in the batch`);

    const next = await onlyDecisionBatch(runtime, [call("mix-3", "bash", probe)]);
    assert.equal(next.decisions[0]?.block, true, `${refusalOutcome}: the real refusal still blocks the next identical proposal`);
    assert.equal(
      next.decisions[0]?.reason,
      "Duplicate bash blocked: member 1 (bash) of 1 follows an identical request that was blocked before execution; this member did not run. Review any existing command result and the current workspace state.",
    );
  }
});

test("a nested timeout followed by a genuine refusal still blocks the script's next identical call", async () => {
  const runtime = nativePiHarness();
  const probe = { command: "run the nested probe then refuse" };
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-557-c", "await tools.bash({ command: 'run the nested probe then refuse' });"),
    children: [
      { call: call("cm-557-c/1", "bash", probe), outcome: "policy-timeout" },
      { call: call("cm-557-c/2", "bash", probe), outcome: "policy-refusal" },
      { call: call("cm-557-c/3", "bash", probe) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, true]);
  assert.equal(result.childResults.length, 0, "nothing in the script executed");
  assert.equal(
    result.childDecisions[2]?.reason,
    "Duplicate bash blocked: nested call 3 (bash) in this codemode script follows an identical request that was blocked before execution; this call did not run. Review any existing command result and the current workspace state.",
  );
});

test("a nested pre-execution audit timeout admits the script's identical retry and later duplicates stay blocked", async () => {
  const runtime = nativePiHarness();
  const probe = { command: "run the bounded nested probe" };
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-557-a", "await tools.bash({ command: 'run the bounded nested probe' });"),
    children: [
      { call: call("cm-557-a/1", "bash", probe), outcome: "policy-timeout" },
      { call: call("cm-557-a/2", "bash", probe), outcome: "success" },
      { call: call("cm-557-a/3", "bash", probe) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, true]);
  assert.equal(result.childResults.length, 1, "the timed-out nested call ran nothing and the retry ran once");
  assert.match(
    result.childDecisions[2]?.reason ?? "",
    /^Duplicate bash blocked: nested call 3 \(bash\) in this codemode script matches an earlier identical request in this script; this call did not run\./,
  );
});

test("a nested audit timeout inside a retry chain still blocks after two actual nested failures", async () => {
  const runtime = nativePiHarness();
  const probe = { command: "run the failing nested command" };
  const result = await dispatchCodemodeParent(runtime, {
    parent: codemodeCall("cm-557-b", "await tools.bash({ command: 'run the failing nested command' });"),
    children: [
      { call: call("cm-557-b/1", "bash", probe), outcome: "error" },
      { call: call("cm-557-b/2", "bash", probe), outcome: "policy-timeout" },
      { call: call("cm-557-b/3", "bash", probe), outcome: "error" },
      { call: call("cm-557-b/4", "bash", probe) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, false, true]);
  assert.equal(result.childResults.length, 2, "only the two real executions ran");
  assert.equal(
    result.childDecisions[3]?.reason,
    "Duplicate bash blocked after repeated failures: nested call 4 (bash) in this codemode script follows two identical executions that failed; this call did not run. Review any existing command result and the current workspace state.",
  );
});

test("#1044: hasLiveCodemodeParent proves only a live admitted direct codemode-script parent", async () => {
  const runtime = nativePiHarness();
  const nestedEvent = (parentToolCallId: string, id: string): unknown[] => [{
    toolCallId: id, toolName: "SessionPeers", input: {}, parentToolCallId,
  }];

  // No assistant batch at all: an unknown correlation proves nothing.
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-1", "code-1/1")), false);

  await runtime.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "code-1", name: "codemode", arguments: { code: "await tools.SessionPeers({})" } },
        { type: "toolCall", id: "read-1", name: "read", arguments: { path: "a.txt" } },
        { type: "toolCall", id: "code-shape", name: "codemode", arguments: { other: true } },
      ],
    },
  });
  const admit = async (id: string, name: string, input: Record<string, unknown>): Promise<void> => {
    await runtime.emit("tool_execution_start", { toolCallId: id, toolName: name, args: input });
    await runtime.emit("tool_call", { toolCallId: id, toolName: name, input });
  };
  await admit("code-1", "codemode", { code: "await tools.SessionPeers({})" });
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-1", "code-1/1")), true,
    "the admitted, live, codemode-shaped direct parent is the own script");

  // A live admitted non-codemode parent is not a script.
  await admit("read-1", "read", { path: "a.txt" });
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("read-1", "read-1/1")), false);
  // A codemode-named call without the validated { code } script input is not one either.
  await admit("code-shape", "codemode", { other: true });
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-shape", "code-shape/1")), false);
  // A wrapper the script itself called is not the top-level's own codemode.
  await runtime.emitNestedCall("code-1", call("code-1/2", "bash", { command: "wrap" }));
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-1/2", "code-1/2/1")), false);
  // A parent that was never preflighted is unknown, even with a rooted id.
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-never", "code-never/1")), false);
  // A non-nested event has no scripted parent to prove.
  assert.equal(runtime.hasLiveCodemodeParent([{ toolCallId: "code-1", toolName: "SessionPeers", input: {} }]), false);

  // Settled parents are stale correlations; a session reset forgets the batch.
  await runtime.emitToolResult({ toolCallId: "code-1", toolName: "codemode", isError: false, content: [] });
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("code-1", "code-1/3")), false);
  await runtime.emit("session_tree");
  assert.equal(runtime.hasLiveCodemodeParent(nestedEvent("read-1", "read-1/2")), false);
});

/**
 * Issue #1194: only consecutive identical calls are duplicates. Each sequence is
 * checked the same way whether its calls arrive as separate native groups, as one
 * native batch, or from one codemode script.
 */
type SequenceRunner = (calls: Array<Omit<Call, "id">>) => Promise<boolean[]>;
const sequenceRunners: Record<string, SequenceRunner> = {
  "separate groups": async (calls) => {
    const runtime = nativePiHarness();
    const blocked: boolean[] = [];
    for (const [index, entry] of calls.entries()) {
      const result = await onlyDecisionBatch(runtime, [{ id: `group-${index}`, ...entry }]);
      blocked.push(result.decisions[0]!.block);
    }
    return blocked;
  },
  "one native batch": async (calls) => {
    const result = await onlyDecisionBatch(nativePiHarness(), calls.map((entry, index) => ({ id: `batch-${index}`, ...entry })));
    return result.decisions.map((decision) => decision.block);
  },
  "one codemode script": async (calls) => {
    const result = await dispatchCodemodeParent(nativePiHarness(), {
      parent: codemodeCall("cm-1194", "sequential calls"),
      children: calls.map((entry, index) => ({ call: { id: `cm-1194/${index + 1}`, ...entry } })),
    });
    return result.childDecisions.map((decision) => decision.block);
  },
};

test("#1194: only consecutive identical calls are duplicates on every native path", async () => {
  const read = (path: string) => ({ name: "read", input: { path } });
  const bash = (command: string) => ({ name: "bash", input: { command } });
  const cases: Array<[string, Array<Omit<Call, "id">>, boolean[]]> = [
    ["A→A", [read("a"), read("a")], [false, true]],
    ["A→B→A", [read("a"), read("b"), read("a")], [false, false, false]],
    ["A→B→C→A", [read("models.json"), bash("cp models.json backup.json"), read("backup.json"), read("models.json")], [false, false, false, false]],
    ["A→B→A→A", [read("a"), read("b"), read("a"), read("a")], [false, false, false, true]],
    ["A→B→A→B", [read("a"), read("b"), read("a"), read("b")], [false, false, false, false]],
    ["git status around an operation", [bash("git status"), bash("git add ."), bash("git status")], [false, false, false]],
    ["service state around an operation", [bash("service status"), bash("service restart"), bash("service status")], [false, false, false]],
    ["same tests after a correction", [bash("run tests"), { name: "ApplyPatch", input: { patch: "fix" } }, bash("run tests")], [false, false, false]],
  ];
  for (const [path, run] of Object.entries(sequenceRunners)) {
    for (const [label, calls, expected] of cases) {
      assert.deepEqual(await run(calls), expected, `${label} as ${path}`);
    }
  }
});

test("#1194: a codemode script rereads the original after backing it up and sees its current contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "prg-consecutive-"));
  try {
    const original = join(root, "models.json");
    const backup = join(root, "models.backup.json");
    await writeFile(original, "before");
    const runtime = nativePiHarness();
    const script = codemodeCall("cm-backup", "read, back up, read backup, read original");
    await runtime.emit("message_end", {
      message: { role: "assistant", content: [{ type: "toolCall", id: script.id, name: script.name, arguments: script.input }] },
    });
    await runtime.emit("tool_execution_start", { toolCallId: script.id, toolName: script.name, args: script.input });
    await runtime.emit("tool_call", { toolCallId: script.id, toolName: script.name, input: script.input });
    let next = 1;
    const issue = async (name: string, input: Record<string, unknown>, execute: () => Promise<string>): Promise<string> => {
      const nested = call(`${script.id}/${next++}`, name, input);
      const decision = await runtime.emitNestedCall(script.id, nested);
      if (decision.block) return `blocked: ${decision.reason}`;
      const output = await execute();
      await runtime.emitNestedToolResult(script.id, nested, "success");
      return output;
    };
    const read = (path: string) => issue("read", { path }, () => readFile(path, "utf8"));

    assert.equal(await read(original), "before");
    assert.equal(await issue("bash", { command: "back up, then change the original" }, async () => {
      await copyFile(original, backup);
      await writeFile(original, "after");
      return "done";
    }), "done");
    assert.equal(await read(backup), "before");
    assert.equal(await read(original), "after", "the reread ran and observed the current file");
    assert.equal(
      await read(original),
      "blocked: Duplicate read blocked: nested call 5 (read) in this codemode script matches an earlier identical request in this script; this call did not run. Use the returned result.",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#1194: a distinct call refused before this guard separates identical calls in a batch and a script", async () => {
  const a = { path: "a.txt" };
  // Pi announces the refused call but never dispatches its tool_call hook (an
  // unknown tool or invalid arguments), or an earlier guard refuses it there.
  const direct = nativePiHarness();
  await direct.emit("message_end", {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "d1", name: "read", arguments: a },
        { type: "toolCall", id: "d2", name: "missing_tool", arguments: {} },
        { type: "toolCall", id: "d3", name: "read", arguments: a },
      ],
    },
  });
  for (const id of ["d1", "d2", "d3"]) {
    await direct.emit("tool_execution_start", { toolCallId: id, toolName: id === "d2" ? "missing_tool" : "read" });
    if (id === "d2") continue;
    const [decision] = await direct.emit("tool_call", { toolCallId: id, toolName: "read", input: a });
    assert.equal(decision, undefined, `${id} is admitted`);
  }

  const nested = nativePiHarness();
  const script = codemodeCall("cm-refused", "refused call between reads");
  await nested.emit("message_end", {
    message: { role: "assistant", content: [{ type: "toolCall", id: script.id, name: script.name, arguments: script.input }] },
  });
  await nested.emit("tool_execution_start", { toolCallId: script.id, toolName: script.name, args: script.input });
  await nested.emit("tool_call", { toolCallId: script.id, toolName: script.name, input: script.input });
  assert.equal((await nested.emitNestedCall(script.id, call("cm-refused/1", "read", a))).block, false);
  await nested.emit("tool_execution_start", {
    toolCallId: "cm-refused/2", toolName: "missing_tool", args: {}, parentToolCallId: script.id,
  });
  assert.equal((await nested.emitNestedCall(script.id, call("cm-refused/3", "read", a))).block, false);
  assert.equal((await nested.emitNestedCall(script.id, call("cm-refused/4", "read", a))).block, true);
});

test("#1194: a distinct call starts a fresh retry allowance and keeps feedback about the current run", async () => {
  const probe = (index: number) => call(`cm-run/${index}`, "bash", { command: "run tests" });
  const result = await dispatchCodemodeParent(nativePiHarness(), {
    parent: codemodeCall("cm-run", "tests around a correction"),
    children: [
      { call: probe(1), outcome: "error" },
      { call: probe(2), outcome: "error" },
      { call: call("cm-run/3", "ApplyPatch", { patch: "fix" }) },
      { call: probe(4), outcome: "error" },
      { call: probe(5), outcome: "error" },
      { call: probe(6) },
    ],
  });
  assert.deepEqual(result.childDecisions.map((decision) => decision.block), [false, false, false, false, false, true]);
  assert.match(result.childDecisions[5]?.reason ?? "", /follows two identical executions that failed/);

  // An older result outside the current run is not offered as this call's result.
  const pending = await dispatchCodemodeParent(nativePiHarness(), {
    parent: codemodeCall("cm-pending", "reread without an observed result"),
    children: [
      { call: call("cm-pending/1", "read", { path: "a" }) },
      { call: call("cm-pending/2", "read", { path: "b" }) },
      { call: call("cm-pending/3", "read", { path: "a" }), outcome: "unknown" },
      { call: call("cm-pending/4", "read", { path: "a" }) },
    ],
  });
  assert.match(pending.childDecisions[3]?.reason ?? "", /outcome was not observed; this call did not run\. This blocked member produced no result\.$/);
});

test("#1194: background starts keep their liveness protection across distinct calls", async () => {
  const start = (id: string) => call(id, "ShellStart", { command: "serve" });
  const other = (id: string) => call(id, "read", { path: "a.txt" });
  let state: StartLiveness = "inactive";
  const harness = () => nativePiHarness({ shellStart: () => ({ state }) });

  const batch = await onlyDecisionBatch(harness(), [start("s1"), other("s2"), start("s3")]);
  assert.deepEqual(batch.decisions.map((decision) => decision.block), [false, false, true], "the earlier start is still pending");
  assert.match(batch.decisions[2]?.reason ?? "", /could not verify whether an identical job is active/);

  for (const [live, blocked] of [["active", true], ["unknown", true], ["inactive", false]] as const) {
    state = "inactive";
    const script = await dispatchCodemodeParent(harness(), {
      parent: codemodeCall("cm-live", "start, read, start"),
      children: [
        { call: start("cm-live/1") },
        { call: other("cm-live/2") },
        { call: start("cm-live/3"), beforePreflight: () => { state = live; } },
      ],
    });
    assert.deepEqual(script.childDecisions.map((decision) => decision.block), [false, false, blocked], `${live} job`);
  }
});

/** An admitted, running codemode script, ready to issue nested calls. */
async function startScript(runtime: ReturnType<typeof nativePiHarness>, id: string): Promise<void> {
  const script = codemodeCall(id, `script ${id}`);
  await runtime.emit("message_end", {
    message: { role: "assistant", content: [{ type: "toolCall", id, name: script.name, arguments: script.input }] },
  });
  await runtime.emit("tool_execution_start", { toolCallId: id, toolName: script.name, args: script.input });
  const [decision] = await runtime.emit("tool_call", { toolCallId: id, toolName: script.name, input: script.input });
  assert.equal(decision, undefined);
}

test("#1194: a wrapper's own calls neither separate nor repeat its caller's calls", async () => {
  for (const outcome of ["success", "error"] as const) {
    const runtime = nativePiHarness();
    await startScript(runtime, "cm-wrap");
    const decisions: boolean[] = [];
    for (const index of [1, 2, 3]) {
      const wrapper = call(`cm-wrap/${index}`, "wrap", { job: 1 });
      const { block } = await runtime.emitNestedCall("cm-wrap", wrapper);
      decisions.push(block);
      if (block) continue;
      const child = call(`${wrapper.id}/1`, "read", { path: "y" });
      assert.equal((await runtime.emitNestedCall(wrapper.id, child)).block, false);
      await runtime.emitNestedToolResult(wrapper.id, child, "success");
      const repeat = await runtime.emitNestedCall(wrapper.id, call(`${wrapper.id}/2`, "read", { path: "y" }));
      assert.equal(repeat.block, true, "the wrapper's own consecutive calls stay protected");
      await runtime.emitNestedToolResult("cm-wrap", wrapper, outcome);
    }
    assert.deepEqual(decisions, outcome === "success" ? [false, true, true] : [false, false, true], outcome);
  }

  // The script's read → wrap → read is A→B→A even when the wrapper reads the same file.
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-outer");
  const issue = async (parent: string, nested: Call): Promise<boolean> => {
    const { block } = await runtime.emitNestedCall(parent, nested);
    return block;
  };
  assert.equal(await issue("cm-outer", call("cm-outer/1", "read", { path: "y" })), false);
  assert.equal(await issue("cm-outer", call("cm-outer/2", "wrap", {})), false);
  assert.equal(await issue("cm-outer/2", call("cm-outer/2/1", "read", { path: "y" })), false);
  assert.equal(await issue("cm-outer", call("cm-outer/3", "read", { path: "y" })), false);
});

test("#1194: concurrent nested calls follow issue order and admit one of each consecutive pair", async () => {
  const run = async (paths: string[], preflightOrder: number[]): Promise<boolean[]> => {
    const runtime = nativePiHarness();
    await startScript(runtime, "cm-all");
    const calls = paths.map((path, index) => call(`cm-all/${index + 1}`, "read", { path }));
    for (const nested of calls) {
      await runtime.emit("tool_execution_start", {
        toolCallId: nested.id, toolName: nested.name, args: nested.input, parentToolCallId: "cm-all",
      });
    }
    const blocked: boolean[] = [];
    for (const index of preflightOrder) {
      blocked[index] = (await runtime.emitNestedCall("cm-all", calls[index]!, { skipStart: true })).block;
    }
    return blocked;
  };
  assert.deepEqual(await run(["a", "a"], [0, 1]), [false, true]);
  assert.deepEqual(await run(["a", "a"], [1, 0]), [true, false], "another handler delayed the first call");
  assert.deepEqual(await run(["a", "b", "a"], [0, 1, 2]), [false, false, false]);
  assert.deepEqual(await run(["a", "b", "a"], [2, 0, 1]), [false, false, false]);
});

test("#1194: a distinct call ends the run after an audit timeout or a blocked repeat", async () => {
  const runtime = nativePiHarness();
  const read = (id: string, path: string) => call(id, "read", { path });
  const first = await dispatchNativeBatch(runtime, [read("t1", "a"), read("t2", "b"), read("t3", "a")], ["policy-timeout"], { refuseDuringPreflight: true });
  assert.deepEqual(first.decisions.map((decision) => decision.block), [false, false, false]);
  const second = await onlyDecisionBatch(runtime, [read("t4", "b"), read("t5", "a"), read("t6", "a")]);
  assert.deepEqual(second.decisions.map((decision) => decision.block), [false, false, true]);
  const third = await onlyDecisionBatch(runtime, [read("t7", "a"), read("t8", "b"), read("t9", "a")]);
  assert.deepEqual(third.decisions.map((decision) => decision.block), [true, false, false], "only the repeat that continues the run is blocked");
});

test("#1194: concurrent retries after a failure share one retry whatever order they preflight in", async () => {
  const path = { path: "a" };
  const announce = async (runtime: ReturnType<typeof nativePiHarness>, nested: Call): Promise<void> => {
    await runtime.emit("tool_execution_start", {
      toolCallId: nested.id, toolName: nested.name, args: nested.input, parentToolCallId: "cm-retry",
    });
  };
  const calls = [1, 2, 3, 4].map((index) => call(`cm-retry/${index}`, "read", path));
  const [first, second, third, fourth] = calls as [Call, Call, Call, Call];
  const consider = async (runtime: ReturnType<typeof nativePiHarness>, nested: Call): Promise<boolean> =>
    (await runtime.emitNestedCall("cm-retry", nested, { skipStart: true })).block;

  for (const outcome of ["pending", "success", "error", "policy-refusal"] as const) {
    const runtime = nativePiHarness();
    await startScript(runtime, "cm-retry");
    for (const nested of [first, second, third]) await announce(runtime, nested);
    assert.equal(await consider(runtime, first), false);
    await runtime.emitNestedToolResult("cm-retry", first, "error");
    assert.equal(await consider(runtime, third), false, "the one retry");
    if (outcome === "policy-refusal") composePolicyRefusal(runtime, third, outcome);
    else if (outcome !== "pending") await runtime.emitNestedToolResult("cm-retry", third, outcome);
    assert.equal(await consider(runtime, second), true, `the delayed call adds no second retry (${outcome})`);
  }

  // Two failures exhaust the allowance even when they ran in reverse order.
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-retry");
  for (const nested of [first, second]) await announce(runtime, nested);
  for (const nested of [second, first]) {
    assert.equal(await consider(runtime, nested), false);
    await runtime.emitNestedToolResult("cm-retry", nested, "error");
  }
  for (const nested of [third, fourth]) {
    await announce(runtime, nested);
    assert.equal(await consider(runtime, nested), true);
  }
});

test("#1194: arguments normalized by validation do not separate identical concurrent calls", async () => {
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-coerce");
  const ids = [1, 2, 3].map((index) => `cm-coerce/${index}`);
  for (const id of ids) {
    await runtime.emit("tool_execution_start", {
      toolCallId: id, toolName: "read", args: { path: "a", limit: "5" }, parentToolCallId: "cm-coerce",
    });
  }
  const blocked: boolean[] = [];
  for (const index of [0, 2, 1]) {
    const nested = call(ids[index]!, "read", { path: "a", limit: 5 });
    blocked[index] = (await runtime.emitNestedCall("cm-coerce", nested, { skipStart: true })).block;
  }
  assert.deepEqual(blocked, [false, true, true]);
});

test("#1194: a refused call whose arguments have no comparable identity still separates identical calls", async () => {
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-shorthand");
  const announce = (index: number, toolName: string, args: unknown) => runtime.emit("tool_execution_start", {
    toolCallId: `cm-shorthand/${index}`, toolName, args, parentToolCallId: "cm-shorthand",
  });
  const consider = async (index: number): Promise<boolean> =>
    (await runtime.emitNestedCall("cm-shorthand", call(`cm-shorthand/${index}`, "foo", { value: "a" }), { skipStart: true })).block;
  await announce(1, "foo", "a");
  assert.equal(await consider(1), false);
  await announce(2, "bar", "x");
  await announce(3, "foo", "a");
  assert.equal(await consider(3), false);
  await announce(4, "foo", "a");
  assert.equal(await consider(4), true);
});

/** One concurrent script call: its arguments as submitted, and as Pi validates them (absent when Pi refuses it). */
interface ConcurrentCall { name?: string; submitted: unknown; validated?: Record<string, unknown> }

/** Announces every call in issue order, preflights them in `order`, and returns each call's blocked state by issue order. */
async function preflightConcurrently(calls: ConcurrentCall[], order: number[]): Promise<Array<boolean | undefined>> {
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-1197");
  for (const [index, { name = "foo", submitted }] of calls.entries()) {
    await runtime.emit("tool_execution_start", {
      toolCallId: `cm-1197/${index + 1}`, toolName: name, args: submitted, parentToolCallId: "cm-1197",
    });
  }
  const blocked = calls.map((): boolean | undefined => undefined);
  for (const index of order) {
    const { name = "foo", validated } = calls[index]!;
    if (!validated) {
      await runtime.emit("tool_execution_end", { toolCallId: `cm-1197/${index + 1}`, toolName: name, isError: true, parentToolCallId: "cm-1197" });
      continue;
    }
    const nested = call(`cm-1197/${index + 1}`, name, validated);
    blocked[index] = (await runtime.emitNestedCall("cm-1197", nested, { skipStart: true })).block;
  }
  return blocked;
}

test("#1197: identical concurrent script calls run once when another handler delays one", async () => {
  const value = (submitted: unknown, validated: unknown): ConcurrentCall => ({ submitted, validated: { value: validated } });
  const cases: Array<[string, ConcurrentCall[]]> = [
    ["a bare string the tool converts", [value("a", "a"), value("a", "a"), value("a", "a")]],
    ["an array the tool converts", [value(["a"], "a"), value(["a"], "a"), value(["a"], "a")]],
    ["bare numbers and numeric strings", [value(5, 5), value("5", 5), value(5, 5)]],
    ["bare numeric strings and numbers", [value("5", "5"), value(5, "5"), value("5", "5")]],
    ["the converted form in the middle", [value("a", "a"), value({ value: "a" }, "a"), value("a", "a")]],
    ["the converted form last", [value("a", "a"), value("a", "a"), value({ value: "a" }, "a")]],
    ["a numeric string field", [value({ value: 5 }, 5), value({ value: "5" }, 5), value({ value: 5 }, 5)]],
    ["a number for a string field", [value({ value: "5" }, "5"), value({ value: 5 }, "5"), value({ value: "5" }, "5")]],
    ["a boolean string field", [value({ value: true }, true), value({ value: "true" }, true), value({ value: true }, true)]],
    ["a single value for an array", [value({ value: ["a"] }, ["a"]), value({ value: "a" }, ["a"]), value({ value: ["a"] }, ["a"])]],
    ["a dropped optional null", [value({ value: 5 }, 5), value({ value: 5, limit: null }, 5), value({ value: 5 }, 5)]],
  ];
  for (const [label, calls] of cases) {
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const expected = calls.map((_, index) => index !== order[0]);
      assert.deepEqual(await preflightConcurrently(calls, order), expected, `${label}, preflighted ${order.join()}`);
    }
  }
});

test("#1197: a delayed or refused distinct call still separates identical concurrent script calls", async () => {
  const same = (submitted: unknown, validated: Record<string, unknown>): ConcurrentCall => ({ submitted, validated });
  const a = same("a", { value: "a" });
  const cases: Array<[string, ConcurrentCall, ConcurrentCall]> = [
    ["another bare string", a, same("b", { value: "b" })],
    ["another tool", a, { name: "bar", ...a }],
    ["another number", same({ limit: 5 }, { limit: 5 }), same({ limit: "6" }, { limit: 6 })],
    ["text that is only numerically equal", same({ path: "1" }, { path: "1" }), same({ path: "01" }, { path: "01" })],
    ["text numerically equal to a submitted number", same({ path: 1 }, { path: "1" }), same({ path: "01" }, { path: "01" })],
    ["a longer array", same({ paths: ["a"] }, { paths: ["a"] }), same({ paths: ["a", "b"] }, { paths: ["a", "b"] })],
    ["an extra argument", same({ path: "a" }, { path: "a" }), same({ path: "a", limit: 1 }, { path: "a", limit: 1 })],
    ["a missing argument", same({ path: "a", limit: 1 }, { path: "a", limit: 1 }), same({ path: "a" }, { path: "a" })],
  ];
  for (const [label, outer, middle] of cases) {
    for (const order of [[0, 1, 2], [0, 2, 1], [2, 0, 1]]) {
      assert.deepEqual(await preflightConcurrently([outer, middle, outer], order), [false, false, false], `${label}, preflighted ${order.join()}`);
      const refused = { ...middle, validated: undefined };
      assert.deepEqual(await preflightConcurrently([outer, refused, outer], order), [false, undefined, false], `${label}, refused`);
    }
  }
});

test("#1197: a call Pi refused separates identical calls unless its arguments were the same", async () => {
  const run = async (submitted: unknown): Promise<Array<boolean | undefined>> => {
    const same: ConcurrentCall = { name: "WebFetch", submitted: { url: "u", limit: 5 }, validated: { url: "u", limit: 5 } };
    return preflightConcurrently([same, { name: "WebFetch", submitted }, same], [0, 1, 2]);
  };
  // Pi drops only declared optional nulls, so an undeclared one makes the call invalid.
  assert.deepEqual(await run({ url: "u", limit: 5, extra: null }), [false, undefined, false]);
  assert.deepEqual(await run({ url: "u", limit: "5" }), [false, undefined, false]);
  assert.deepEqual(await run({ limit: 5, url: "u" }), [false, undefined, true]);
});

test("#1197: a tool that rewrites its announced arguments does not hide an identical delayed call", async () => {
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-rewrite");
  const announced = [1, 2, 3].map(() => ({ path: "a", edits: '[{"oldText":"a"}]' }) as Record<string, unknown>);
  for (const [index, args] of announced.entries()) {
    await runtime.emit("tool_execution_start", { toolCallId: `cm-rewrite/${index + 1}`, toolName: "edit", args, parentToolCallId: "cm-rewrite" });
  }
  const blocked: boolean[] = [];
  for (const index of [0, 2, 1]) {
    // Pi's edit tool parses `edits` in place while preparing the call.
    announced[index]!.edits = [{ oldText: "a" }];
    const nested = call(`cm-rewrite/${index + 1}`, "edit", { path: "a", edits: [{ oldText: "a" }] });
    blocked[index] = (await runtime.emitNestedCall("cm-rewrite", nested, { skipStart: true })).block;
  }
  assert.deepEqual(blocked, [false, true, true]);
});

test("#1197: a blocked call made by another nested call is described relative to that caller", async () => {
  const runtime = nativePiHarness();
  await startScript(runtime, "cm-caller");
  const read = { path: "a.txt" };
  assert.equal((await runtime.emitNestedCall("cm-caller", call("cm-caller/1", "ls", { path: "." }))).block, false);
  assert.equal((await runtime.emitNestedCall("cm-caller", call("cm-caller/2", "wrap", {}))).block, false);
  const first = call("cm-caller/2/1", "read", read);
  assert.equal((await runtime.emitNestedCall("cm-caller/2", first)).block, false);
  await runtime.emitNestedToolResult("cm-caller/2", first, "success");
  assert.equal(
    (await runtime.emitNestedCall("cm-caller/2", call("cm-caller/2/2", "read", read))).reason,
    "Duplicate read blocked: nested call 2 (read) made by nested call 2 (wrap) matches an earlier identical request in this sequence; this call did not run. Use the returned result.",
  );

  // The script's own calls keep their wording and their own positions.
  const own = call("cm-caller/3", "read", read);
  assert.equal((await runtime.emitNestedCall("cm-caller", own)).block, false);
  await runtime.emitNestedToolResult("cm-caller", own, "success");
  assert.equal(
    (await runtime.emitNestedCall("cm-caller", call("cm-caller/4", "read", read))).reason,
    "Duplicate read blocked: nested call 4 (read) in this codemode script matches an earlier identical request in this script; this call did not run. Use the returned result.",
  );
});
