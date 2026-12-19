/**
 * Focused tests for holding a tool-protection denial for an operator decision
 * before refusal accounting (issue #1129). Fixtures are inert: no tool, auditor
 * process or network operation runs here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG, type ReviewGateConfig } from "../src/config";
import { NativeToolCallPreflight } from "../src/tool-call-preflight";
import {
  effectiveToolProtectionSettings,
  type ToolProtectionConfig,
} from "../src/tool-protection/config";
import {
  createToolProtectionCoordinator,
  type ToolProtectionCoordinatorOptions,
  type ToolProtectionOverrideProposal,
} from "../src/tool-protection/coordinator";
import { TOOL_PROTECTION_DISPLAY_CUSTOM_TYPE } from "../src/tool-protection/display";
import type {
  ProtectionAuditorRequest,
  ProtectionAuditorResult,
} from "../src/tool-protection/runner";
import type { AuditorRecordOutcome } from "../src/tool-protection/session-record";

type HookHandler = (...args: unknown[]) => unknown;

const FAIL = { output: '{"decision":"FAIL","reason":"Operation may exceed the requested scope."}' };
const PASS = { output: '{"decision":"PASS"}' };
const HTTP_500 = { error: "Auditor request failed: HTTP 500." };
const TIMEOUT = { error: "Auditor timed out after 5000ms.", timedOut: true as const };

const tick = () => new Promise((resolve) => setImmediate(resolve));

function config(overrides: Partial<ToolProtectionConfig> = {}): ReviewGateConfig {
  return {
    ...DEFAULT_CONFIG,
    toolProtection: {
      level: "aligned",
      auditor: { source: "pi", model: "synthetic/model", thinkingLevel: "high" },
      scope: "all",
      toolNames: [],
      timeoutMs: 5_000,
      maxContextChars: 200_000,
      retainAuditorSessions: false,
      ...overrides,
    },
  } as ReviewGateConfig;
}

type Reply = Partial<ProtectionAuditorResult> | (() => Promise<Partial<ProtectionAuditorResult>>);

/** A coordinator on a fake host, answering each audit with the next reply. */
function harness(replies: Reply[], options: Partial<ToolProtectionCoordinatorOptions> = {}) {
  const audits: ProtectionAuditorRequest[] = [];
  const hooks = new Map<string, HookHandler[]>();
  const entries: unknown[] = [];
  const pi = {
    on(name: string, handler: HookHandler) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    appendEntry(customType: string, data: unknown) {
      if (customType === TOOL_PROTECTION_DISPLAY_CUSTOM_TYPE) entries.push(data);
    },
  };
  const coordinator = createToolProtectionCoordinator({
    config: () => config(),
    cwd: () => "/work",
    role: "primary",
    runAuditor: (async (request: ProtectionAuditorRequest) => {
      const reply = replies[audits.length];
      audits.push(request);
      assert.ok(reply, "an unexpected audit was started");
      return { durationMs: 1, ...(typeof reply === "function" ? await reply() : reply) };
    }) as ToolProtectionCoordinatorOptions["runAuditor"],
    ...options,
  });
  coordinator.registerHooks(pi);
  return {
    coordinator,
    audits,
    entries,
    pi,
    async emit(name: string, ...args: unknown[]) {
      const results: unknown[] = [];
      for (const handler of hooks.get(name) ?? []) results.push(await handler(...args));
      return results.filter((value) => value !== undefined);
    },
  };
}

/** An operator whose decisions the test resolves by hand. */
function operator() {
  const proposals: ToolProtectionOverrideProposal[] = [];
  const decide: Array<(allowed: boolean) => void> = [];
  return {
    proposals,
    decide,
    override: (proposal: ToolProtectionOverrideProposal) => new Promise<boolean>((resolve) => {
      proposals.push(proposal);
      decide.push(resolve);
    }),
    async asked(count = 1) {
      for (let attempt = 0; attempt < 50 && proposals.length < count; attempt += 1) await tick();
      assert.equal(proposals.length, count, "the operator was not asked as expected");
    },
  };
}

function call(
  id: string,
  input: Record<string, unknown> = { command: "echo hi" },
  options: { signal?: AbortSignal; parent?: string } = {},
): unknown[] {
  return [
    { toolCallId: id, toolName: "bash", input, ...(options.parent ? { parentToolCallId: options.parent } : {}) },
    {
      ui: {},
      cwd: "/work",
      getSystemPrompt: () => "GOVERNING: complete the bounded synthetic task.",
      sessionManager: { buildContextEntries: () => [] },
      ...(options.signal ? { signal: options.signal } : {}),
    },
  ];
}

/** Evidence texts the auditor was given for one request. */
function gateEvidence(request: ProtectionAuditorRequest): string[] {
  const variable = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n\n") + 2)) as {
    evidence?: Array<{ origin: string; text: string }>;
  };
  return (variable.evidence ?? []).filter((item) => /gate/i.test(item.origin)).map((item) => item.text);
}

test("an approved denial releases the exact pending call with no refusal effect or reusable approval", async () => {
  for (const [reply, auditorError, reason] of [
    [FAIL, false, /^Operation may exceed the requested scope\.$/],
    [HTTP_500, true, /^Auditor request failed: HTTP 500\.$/],
    [TIMEOUT, true, /^Auditor timed out after 5000ms\.$/],
    [{ output: "not a decision" }, true, /^invalid auditor response/],
    [async () => { throw new Error("socket closed"); }, true, /socket closed/],
  ] as Array<[Reply, boolean, RegExp]>) {
    const host = harness([reply, FAIL]);
    const user = operator();
    const input = { command: "echo hi" };
    const args = call("held", input);
    const admission = host.coordinator.admitToolCall(args, user.override);
    await user.asked();
    assert.equal(host.entries.length, 0, "nothing is presented as refused while the call is held");
    assert.equal(user.proposals[0]!.toolName, "bash");
    assert.equal(user.proposals[0]!.input, input);
    assert.equal(user.proposals[0]!.auditorError, auditorError);
    assert.match(user.proposals[0]!.reason, reason);
    user.decide[0]!(true);
    assert.equal(await admission, undefined);
    assert.deepEqual(input, { command: "echo hi" });
    assert.equal(host.audits.length, 1, "approval starts no second audit");
    assert.deepEqual(host.entries, [], "approval publishes no refusal");
    const result = { toolCallId: "held", toolName: "bash", content: [{ type: "text", text: "hi" }], isError: false };
    assert.deepEqual(await host.emit("tool_result", result), [], "the native result is untouched");

    // A later identical proposal is audited afresh, sees no fabricated refusal,
    // and is denied on its own.
    const later = host.coordinator.admitToolCall(call("later", { command: "echo hi" }), user.override);
    await user.asked(2);
    assert.deepEqual(gateEvidence(host.audits[1]!), []);
    user.decide[1]!(false);
    assert.match((await later)!.reason, /^Tool protection: FAIL/);
  }
});

test("a kept-blocked denial returns exactly what the same denial returns without an override", async () => {
  for (const reply of [FAIL, HTTP_500, TIMEOUT, { output: "not a decision" }]) {
    const plain = harness([reply, PASS]);
    const held = harness([reply, PASS]);
    const expected = await plain.coordinator.admitToolCall(call("first"));
    assert.equal(expected?.block, true);
    const actual = await held.coordinator.admitToolCall(call("first"), async () => false);
    assert.deepEqual(actual, expected);
    assert.deepEqual(held.entries, plain.entries);
    await plain.coordinator.admitToolCall(call("second"));
    await held.coordinator.admitToolCall(call("second"));
    assert.deepEqual(gateEvidence(held.audits[1]!), gateEvidence(plain.audits[1]!));
    assert.equal(gateEvidence(plain.audits[1]!).length, 1);
  }
});

test("an override that throws or rejects keeps the call blocked", async () => {
  for (const override of [
    () => { throw new Error("no UI"); },
    () => Promise.reject(new Error("no UI")),
    () => Promise.resolve("yes" as unknown as boolean),
  ]) {
    const refusal = await harness([FAIL]).coordinator.admitToolCall(call("held"), override);
    assert.match(refusal!.reason, /^Tool protection: FAIL — Operation may exceed/);
  }
});

test("the operator is never asked about a call that is allowed", async () => {
  const never = async (): Promise<boolean> => { throw new Error("the operator must not be asked"); };
  assert.equal(await harness([PASS]).coordinator.admitToolCall(call("pass"), never), undefined);
  const off = harness([], { config: () => config({ level: "off", auditor: null }) });
  assert.equal(await off.coordinator.admitToolCall(call("off"), never), undefined);
  const outside = harness([], { config: () => config({ scope: "selected", toolNames: ["edit"] }) });
  assert.equal(await outside.coordinator.admitToolCall(call("outside"), never), undefined);
});

test("a denial that never reached the auditor is offered as an auditor error", async () => {
  for (const options of [
    { loadError: () => "stored settings are invalid." },
    { config: () => config({ auditor: null }) },
    { config: () => config({ maxContextChars: 1 }) },
  ] as Array<Partial<ToolProtectionCoordinatorOptions>>) {
    const host = harness([], options);
    const user = operator();
    const admission = host.coordinator.admitToolCall(call("unaudited"), user.override);
    await user.asked();
    assert.equal(user.proposals[0]!.auditorError, true);
    user.decide[0]!(true);
    assert.equal(await admission, undefined);
    assert.deepEqual(host.entries, []);
  }
});

test("a policy change during the audit is offered, and a change during the hold does not void the decision", async () => {
  let revision = 0;
  const host = harness([async () => { revision += 1; return PASS; }], { revision: () => revision });
  const user = operator();
  const admission = host.coordinator.admitToolCall(call("policy"), user.override);
  await user.asked();
  assert.equal(user.proposals[0]!.auditorError, true);
  assert.match(user.proposals[0]!.reason, /audit invalidated/);
  revision += 1;
  user.decide[0]!(true);
  assert.equal(await admission, undefined);
});

test("an execution ending during audit cannot be offered afterwards", async () => {
  const host = harness([async () => {
    await host.emit("tool_execution_end", { toolCallId: "ended", toolName: "bash" });
    return FAIL;
  }]);
  let prompts = 0;
  const result = await host.coordinator.admitToolCall(call("ended"), async () => { prompts++; return true; });
  assert.equal(result?.block, true);
  assert.equal(prompts, 0);
});

test("an ended script's still-auditing child never enters the operator queue", async () => {
  const host = harness([async () => {
    host.coordinator.retirePendingOverride("code/1");
    return FAIL;
  }]);
  let prompts = 0;
  const result = await host.coordinator.admitToolCall(call("code/1", undefined, { parent: "code" }), async () => {
    prompts++;
    return true;
  });
  assert.equal(result?.block, true);
  assert.equal(prompts, 0);
});

test("a changed invocation cannot be released using the original preflight", async () => {
  const input = { command: "original" };
  const host = harness([async () => { input.command = "different"; return FAIL; }]);
  let prompts = 0;
  const result = await host.coordinator.admitToolCall(call("changed", input), async () => { prompts++; return true; });
  assert.equal(result?.block, true);
  assert.equal(prompts, 0);

  let cwd = "/work";
  const moved = harness([FAIL], { cwd: () => cwd });
  const held = await moved.coordinator.admitToolCall(call("moved"), async () => { cwd = "/elsewhere"; return true; });
  assert.equal(held?.block, true);
});

test("a call that is cancelled, reset or unbindable when denied is not offered", async () => {
  const asked: string[] = [];
  const track = (name: string) => async () => { asked.push(name); return true; };

  const controller = new AbortController();
  const cancelled = harness([async () => { controller.abort(); return { error: "Auditor was aborted." }; }]);
  assert.match((await cancelled.coordinator.admitToolCall(
    call("cancelled", undefined, { signal: controller.signal }), track("cancelled")))!.reason, /audit cancelled/);

  const reset = harness([async () => { reset.coordinator.reset(); return FAIL; }]);
  assert.match((await reset.coordinator.admitToolCall(call("reset"), track("reset")))!.reason, /audit invalidated/);

  assert.match((await harness([]).coordinator.admitToolCall(
    [{ toolName: "bash", input: {} }], track("unbound")))!.reason, /could not be bound to a call identity/);
  assert.match((await harness([]).coordinator.admitToolCall(
    call("unstable", { command: () => "x" }), track("unstable")))!.reason, /could not be reduced to a stable identity/);
  assert.deepEqual(asked, []);
});

test("approval cannot release a call that changed, was cancelled, or lost its session while held", async () => {
  const cases: Array<[string, RegExp, (context: {
    input: Record<string, unknown>; controller: AbortController; host: ReturnType<typeof harness>;
  }) => void]> = [
    ["changed", /^Tool protection: audit invalidated — the proposed call changed/, ({ input }) => { input.command = "echo other"; }],
    ["cancelled", /^Tool protection: audit cancelled/, ({ controller }) => controller.abort()],
    ["reset", /^Tool protection: audit invalidated — the session or branch/, ({ host }) => host.coordinator.reset()],
  ];
  for (const [name, reason, breakBinding] of cases) {
    const host = harness([TIMEOUT]);
    const user = operator();
    const input = { command: "echo hi" };
    const controller = new AbortController();
    const admission = host.coordinator.admitToolCall(call(name, input, { signal: controller.signal }), user.override);
    await user.asked();
    breakBinding({ input, controller, host });
    user.decide[0]!(true);
    const refusal = await admission;
    assert.match(refusal!.reason, reason);
    assert.equal(refusal!.auditTimeout, undefined, `${name} is not accounted as an auditor timeout`);
  }
});

test("cancellation ends a hold the operator never answers", async () => {
  const host = harness([FAIL]);
  const user = operator();
  const controller = new AbortController();
  const admission = host.coordinator.admitToolCall(call("held", undefined, { signal: controller.signal }), user.override);
  await user.asked();
  controller.abort();
  assert.match((await admission)!.reason, /^Tool protection: audit cancelled/);
});

test("a nested call is held individually and approval leaves its root without a refusal", async () => {
  const host = harness([FAIL, FAIL]);
  const user = operator();
  const allowed = host.coordinator.admitToolCall(call("edit", { command: "edit" }, { parent: "script" }), user.override);
  await user.asked();
  user.decide[0]!(true);
  assert.equal(await allowed, undefined);
  const refused = host.coordinator.admitToolCall(call("other", { command: "other" }, { parent: "script" }), user.override);
  await user.asked(2);
  user.decide[1]!(false);
  assert.equal((await refused)!.block, true);
  const [annotated] = await host.emit("tool_result", {
    toolCallId: "script", toolName: "codemode", content: [{ type: "text", text: "done" }], isError: false,
  }) as Array<{ content: Array<{ text: string }> }>;
  assert.match(annotated!.content[0]!.text, /^Tool protection: 1 nested call\(s\) refused/);
});

test("concurrent denials are offered independently and may resolve in any order", async () => {
  const host = harness([FAIL, HTTP_500]);
  const user = operator();
  const first = host.coordinator.admitToolCall(call("a", { command: "a" }), user.override);
  const second = host.coordinator.admitToolCall(call("b", { command: "b" }), user.override);
  await user.asked(2);
  user.decide[1]!(true);
  assert.equal(await second, undefined);
  user.decide[0]!(false);
  assert.match((await first)!.reason, /^Tool protection: FAIL/);
});

test("the operator is asked before retention finishes, and the record keeps the auditor's own outcome", async () => {
  for (const [reply, expected] of [
    [FAIL, { status: "decision", decision: "FAIL", reason: "Operation may exceed the requested scope." }],
    [TIMEOUT, { status: "timeout", error: "Auditor timed out after 5000ms." }],
  ] as Array<[Reply, AuditorRecordOutcome]>) {
    const order: string[] = [];
    const outcomes: AuditorRecordOutcome[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const host = harness([reply], {
      config: () => config({ retainAuditorSessions: true }),
      openAuditorRecord: async () => {
        order.push("retention");
        await slow;
        return { complete: (outcome) => { outcomes.push(outcome); return { saved: "complete" } as never; } };
      },
    });
    // Approval is not delayed by a record that is still being written.
    assert.equal(await host.coordinator.admitToolCall(call("held"), async () => { order.push("operator"); return true; }), undefined);
    assert.deepEqual(order, ["operator", "retention"]);
    release();
    await tick();
    assert.deepEqual(outcomes, [expected]);
  }
});

test("a retention defect during a hold is disclosed on the refusal and never blocks an approval", async () => {
  for (const allowed of [true, false]) {
    let failing = false;
    const host = harness([async () => { failing = true; return FAIL; }], {
      config: () => config({ retainAuditorSessions: true }),
      // Reached by the record draft, outside the writer's own guarded seam.
      taskId: () => { if (failing) throw new Error("synthetic draft defect"); return undefined; },
    });
    const user = operator();
    const warnings: string[] = [];
    const args = call("held");
    Object.assign(args[1] as object, { ui: { notify: (message: string) => warnings.push(message) } });
    const admission = host.coordinator.admitToolCall(args, user.override);
    await user.asked();
    await tick();
    user.decide[0]!(allowed);
    const refusal = await admission;
    if (allowed) {
      assert.equal(refusal, undefined);
      await tick();
      assert.match(warnings.join(""), /synthetic draft defect/);
    } else assert.match(refusal!.reason, /^Tool protection: FAIL — [^]*synthetic draft defect/);
  }
});

test("an approved call keeps native duplicate accounting as an ordinary admitted call", async () => {
  const host = harness([FAIL, FAIL]);
  const preflight = new NativeToolCallPreflight();
  preflight.registerLifecycleHooks(host.pi);
  let compose: HookHandler = () => undefined;
  preflight.registerToolCallHook(host.pi, (...args) => compose(...args));
  compose = async (...args) => {
    const native = preflight.preflight(args);
    if (native) return native;
    const refusal = await host.coordinator.admitToolCall(args, async () => true);
    if (refusal) preflight.markPolicyBlocked("a", "bash", refusal.reason);
    return refusal;
  };
  const [, ctx] = call("a");
  const duplicate = { command: "echo hi" };
  await host.emit("message_end", {
    message: {
      role: "assistant",
      content: ["a", "b"].map((id) => ({ type: "toolCall", id, name: "bash", arguments: duplicate })),
    },
  }, ctx);
  for (const id of ["a", "b"]) {
    await host.emit("tool_execution_start", { toolCallId: id, toolName: "bash", args: duplicate }, ctx);
  }
  assert.deepEqual(await host.emit("tool_call", { toolCallId: "a", toolName: "bash", input: duplicate }, ctx), []);
  assert.ok(preflight.admittedSubmittedFingerprint("a", "bash"), "the approved call stays admitted");
  const [second] = await host.emit("tool_call", { toolCallId: "b", toolName: "bash", input: duplicate }, ctx) as Array<{ reason: string }>;
  assert.match(second!.reason, /Duplicate bash blocked/);
  assert.equal(host.audits.length, 1, "approval bypasses no duplicate guard");
});

test("a pinned delegated executor without an override refuses immediately as before", async () => {
  const host = harness([FAIL], {
    role: "executor",
    pinned: () => ({ settings: effectiveToolProtectionSettings(config()) }),
  });
  assert.deepEqual(await host.coordinator.admitToolCall(call("worker")), {
    block: true,
    reason: "Tool protection: FAIL — Operation may exceed the requested scope. The bash call did not run.",
  });
  assert.equal(host.entries.length, 1);
});
