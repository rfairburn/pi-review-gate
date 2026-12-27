/**
 * #961: schema-aware evidence for Review Gate's own managed MCP tools, identity-only
 * naming of every other root call, and the host's exact server-name restriction.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { buildEvidenceBundle, renderEvidenceMarkdown, createEvidenceState, isUncapturedToolEvidence, projectObservedToolEvidence, type EvidenceEvent } from "../src/evidence";
import { EXECUTION_TOOL_ACTIONS, EXECUTION_TOOL_NAMES } from "../src/execution/tool-names";
import { sharedManagedToolDescriptor } from "../src/execution/tool";
import { BACKGROUND_TASK_STATES } from "../src/execution/task-state";
import { SESSION_HOSTS_TOOL_NAME, sessionHostsResult, sessionHostsToolSchema } from "../src/session-host/hosts-tool";
import {
  CLAUDE_REVIEW_MANAGED_SESSION_TOOLS,
  CLAUDE_REVIEW_MANAGED_TASK_STATES,
  CLAUDE_REVIEW_MANAGED_TOOLS,
  parseClaudeReviewManagedToolName,
  projectClaudeManagedToolInput,
  projectClaudeManagedToolResult,
} from "../src/session-host/native-review-managed-evidence";
import {
  claudeReviewIdentityEvidence,
  decodeNativeReviewClientFrame,
  encodeNativeReviewToolObservation,
  hasClaudeReviewToolPayloadEvidence,
  isClaudeReviewIdentityEvidence,
  redactNativeReviewToolObservation,
  restrictClaudeReviewManagedEvidence,
  type NativeReviewBootstrap,
  type NativeReviewToolObservation,
} from "../src/session-host/native-review-hook-protocol";
import { SESSION_SPAWN_TOOL_NAME, sessionSpawnToolSchema } from "../src/session-host/spawn-tool";
import { sessionPeerHostId } from "../src/session-host/session-peer";
import { SESSION_PEER_TOOL_NAMES, sessionPeersToolSchema, sessionSendToolSchema } from "../src/session-host/session-peer-tools";

const SERVER = `pi_review_gate_${"0123456789abcdef".repeat(2)}`;
const BOOTSTRAP: NativeReviewBootstrap = {
  version: 1, socketPath: "/tmp/prg-test.sock", generation: "11111111-1111-4111-8111-111111111111",
  instanceId: "22222222-2222-4222-8222-222222222222", backend: "claude", token: "a".repeat(64),
};

function tracked(): { lost: () => void; readonly value: boolean } {
  let value = false;
  return { lost: () => { value = true; }, get value() { return value; } };
}

/** A schema-typed sample value for one JSON-schema property. */
function sample(schema: Record<string, unknown>): unknown {
  if (Array.isArray(schema.oneOf)) return sample(schema.oneOf[0] as Record<string, unknown>);
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case "string": return "x";
    case "integer": return 1;
    case "boolean": return true;
    case "array": return [sample(schema.items as Record<string, unknown>)];
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, sample(value)]));
    }
    default: throw new Error(`unhandled schema type ${String(schema.type)}`);
  }
}

test("#961: the restated managed names and task states stay pinned to their canonical sources", () => {
  assert.deepEqual([...CLAUDE_REVIEW_MANAGED_TASK_STATES], [...BACKGROUND_TASK_STATES]);
  assert.deepEqual([...CLAUDE_REVIEW_MANAGED_SESSION_TOOLS], [SESSION_SPAWN_TOOL_NAME, SESSION_HOSTS_TOOL_NAME, ...SESSION_PEER_TOOL_NAMES]);
  assert.deepEqual([...CLAUDE_REVIEW_MANAGED_TOOLS], [
    ...EXECUTION_TOOL_ACTIONS.map((action) => EXECUTION_TOOL_NAMES[action]), SESSION_SPAWN_TOOL_NAME, SESSION_HOSTS_TOOL_NAME,
    ...SESSION_PEER_TOOL_NAMES,
  ]);
});

test("#961: only this project's managed tool names on the host server grammar are payload-eligible", () => {
  assert.deepEqual(parseClaudeReviewManagedToolName(`mcp__${SERVER}__SubtasksMarkClean`), { serverName: SERVER, tool: "SubtasksMarkClean" });
  assert.deepEqual(parseClaudeReviewManagedToolName(`mcp__${SERVER}__SessionSpawn`), { serverName: SERVER, tool: "SessionSpawn" });
  for (const name of [
    `mcp__${SERVER.toUpperCase()}__SubtasksMarkClean`, `mcp__${SERVER}x__SubtasksMarkClean`, `mcp__${SERVER}__YouShouldKnow`,
    `mcp__${SERVER}__subtasksmarkclean`, "mcp__probe_echo__SubtasksMarkClean", "SubtasksMarkClean", "ToolSearch", undefined,
  ]) assert.equal(parseClaudeReviewManagedToolName(name), undefined, String(name));
  assert.equal(hasClaudeReviewToolPayloadEvidence(`mcp__${SERVER}__SubtasksStart`), true);
  assert.equal(hasClaudeReviewToolPayloadEvidence("Bash"), true);
  assert.equal(hasClaudeReviewToolPayloadEvidence("mcp__probe_echo__Echo"), false);
  assert.equal(hasClaudeReviewToolPayloadEvidence("Agent"), false);
});

test("#961: each managed tool's input projection keeps exactly its canonical schema fields", () => {
  const schemas: Record<string, Record<string, unknown>> = Object.fromEntries(EXECUTION_TOOL_ACTIONS.map((action) => {
    const descriptor = sharedManagedToolDescriptor(action);
    return [descriptor.name, descriptor.parameters];
  }));
  // The widest advertised SessionSpawn shape (routing and workspace creation enabled).
  schemas[SESSION_SPAWN_TOOL_NAME] = sessionSpawnToolSchema(40, { routing: true, createWorkspace: true });
  schemas[SESSION_HOSTS_TOOL_NAME] = sessionHostsToolSchema();
  schemas.SessionPeers = sessionPeersToolSchema();
  schemas.SessionSend = sessionSendToolSchema();
  for (const tool of CLAUDE_REVIEW_MANAGED_TOOLS) {
    const input = sample(schemas[tool]!) as Record<string, unknown>;
    if (tool === "SessionSend") {
      input.hostId = sessionPeerHostId("managed-schema-fixture");
      input.sessionId = `s_${"A".repeat(43)}`;
    }
    const flag = tracked();
    const projected = projectClaudeManagedToolInput(tool, input, flag.lost);
    assert.equal(flag.value, false, `${tool}: every canonical field is projected`);
    assert.deepEqual(projected, input, `${tool}: nothing else is added or dropped`);
  }
  const watchInput = {
    executionId: "exec-watch",
    wake_on: { match: ["ENOSPC", "out of memory"], sources: ["tool_result"] },
  };
  const watchFlag = tracked();
  assert.deepEqual(projectClaudeManagedToolInput("SubtasksWatch", watchInput, watchFlag.lost), watchInput);
  assert.equal(watchFlag.value, false, "the watch pattern and source filters remain managed evidence");

  // A parameterless tool may be called with no argument object at all.
  for (const tool of ["SubtasksMarkClean", "SessionHosts", "SessionPeers"]) {
    const flag = tracked();
    assert.deepEqual(projectClaudeManagedToolInput(tool, undefined, flag.lost), {});
    assert.equal(flag.value, false);
  }
});

test("#961: managed input projection drops unknown fields and over-cap or unsafe text and marks it incomplete", () => {
  const extra = tracked();
  assert.deepEqual(projectClaudeManagedToolInput("SubtasksSteer", {
    executionId: "exec-1", taskId: "task-1", instructions: "go", hidden: "private-extra",
  }, extra.lost), { executionId: "exec-1", taskId: "task-1", instructions: "go" });
  assert.equal(extra.value, true);
  const oversized = tracked();
  const projected = projectClaudeManagedToolInput("SubtasksContinue", {
    taskId: "x".repeat(20_001), instructions: "continue",
  }, oversized.lost);
  assert.equal(oversized.value, true);
  assert.deepEqual(projected, { instructions: "continue" });
  const media = tracked();
  projectClaudeManagedToolInput("SessionSpawn", { workspace: "/w", title: "t", prompt: "see data:image/png;base64,AAAA" }, media.lost);
  assert.equal(media.value, true);
});

test("#1260: hosted Claude managed calls retain both ends of long instructions and task lists", () => {
  const instructions = `first password=private-value\n${"x".repeat(50_000)}\nlast diagnostic`;
  const tasks = Array.from({ length: 128 }, (_, index) => ({
    title: `task-${index}`, instructions: index === 0 || index === 127 ? instructions : "run tests", acceptanceCriteria: ["a"],
  }));
  for (const [tool, input] of [
    ["SubtasksStart", { kind: "execute", tasks }], ["SubtasksAdd", { tasks }],
    ["SubtasksContinue", { instructions }], ["SubtasksSteer", { instructions }],
    ["SessionSpawn", { prompt: instructions }],
  ] as const) {
    const flag = tracked();
    const toolInput = projectClaudeManagedToolInput(tool, input, flag.lost);
    assert.equal(flag.value, true, tool);
    const { event } = projectObservedToolEvidence({ stage: "start", adapter: "claude-cli", toolName: `mcp__${SERVER}__${tool}`, toolInput });
    assert.doesNotMatch(JSON.stringify(event), /private-value/);
    const detail = JSON.parse(event.detail!);
    if ("tasks" in input) {
      assert.equal(detail.tasks[0].title, "task-0");
      assert.match(detail.tasks[9], /entries 10-119 of 128 omitted/);
      assert.equal(detail.tasks.at(-1).title, "task-127");
    }
    const retained = detail.tasks?.at(-1).instructions ?? detail.instructions ?? detail.prompt;
    assert.match(retained, /^first password=\[REDACTED\][\s\S]*characters \d+-\d+ of 500\d+ omitted[\s\S]*last diagnostic$/, tool);
  }

  // Even with every nested list at its limit the marker names the source list.
  const wide = tasks.slice(0, 30).map(task => ({ ...task, acceptanceCriteria: Array(20).fill("w".repeat(400)) }));
  const input = projectClaudeManagedToolInput("SubtasksAdd", { tasks: wide }, tracked().lost);
  const kept = input?.tasks as { title: string }[];
  assert.equal(kept[0]?.title, "task-0");
  assert.equal(kept.at(-1)?.title, "task-29");
  assert.match(JSON.stringify(kept), /entries \d+-\d+ of 30 omitted/);
  assert.ok(JSON.stringify(input, null, 2).length <= 20_000);
});

test("#961: a managed result keeps only its outcome, task states, and gate/group status", () => {
  const text = [
    "Conflict gate cleared for 2 path(s); each landed task's group aggregate is included below. token=abc123secret",
    "Group aggregate for exec-aa11 / task-bb22:",
    "Execution exec-aa11 COMPLETE: 2/2 tasks landed.",
    "All requested task outputs have landed; aggregate verification is now appropriate.",
    "- task-bb22 · private · title · with · separators · landed",
    "- task-cc33 · second title · running · live control: steer yes, interrupt no",
    "  current authoritative outcome: worker-private-claim",
    "  recent historical activity (earlier phases may be superseded):",
    "  - 7 · running · worker-private-activity",
    "    deep read entry-1 · chunk 0: worker-private-deep-read",
    "Research exec-dd44 IN PROGRESS: 0/1 reports; 1 not reports.",
  ].join("\n");
  const flag = tracked();
  const result = projectClaudeManagedToolResult("SubtasksMarkClean", [{ type: "text", text }], false, flag.lost);
  assert.deepEqual(result, {
    outcome: "Conflict gate cleared for 2 path(s); each landed task's group aggregate is included below. token=[REDACTED]",
    tasks: [{ taskId: "task-bb22", state: "landed" }, { taskId: "task-cc33", state: "running" }],
    status: [
      "Group aggregate for exec-aa11 / task-bb22:",
      "Execution exec-aa11 COMPLETE: 2/2 tasks landed.",
      "Research exec-dd44 IN PROGRESS: 0/1 reports; 1 not reports.",
    ],
  });
  assert.equal(flag.value, true, "omitted detail always marks the summary incomplete");
  assert.doesNotMatch(JSON.stringify(result), /worker-private|abc123secret|private · title/);

  const only = tracked();
  assert.deepEqual(projectClaudeManagedToolResult("SubtasksMarkClean", [{ type: "text", text: "No workspace conflict gate is active." }], false, only.lost),
    { outcome: "No workspace conflict gate is active." });
  assert.equal(only.value, false, "a one-line result is whole");

  // A failure keeps no text at all, not even its outcome line: worker or executor diagnostics stay out.
  const failed = tracked();
  assert.equal(projectClaudeManagedToolResult("SubtasksSteer", [{ type: "text", text: "SubtasksSteer failed: worker-private-diagnostic" }], true, failed.lost),
    undefined);
  assert.equal(failed.value, true);
});

test("#961: managed clipping, typed SessionHosts results, and non-text results stay bounded", () => {
  const clipped = tracked();
  const long = projectClaudeManagedToolResult("SubtasksWatch", [{ type: "text", text: `password=${"s".repeat(40)} ${"w".repeat(600)}` }],
    false, clipped.lost) as { outcome: string };
  assert.equal(clipped.value, true);
  assert.match(long.outcome, /^password=\[REDACTED\] w+ \[\.\.\. clipped \.\.\.\]$/, "redacted before it is clipped");

  // The unmodified canonical result envelope: ids and kinds from structuredContent, never labels.
  const snapshot = sessionHostsResult({ ownKinds: ["pi", "claude"], hosts: [{ id: "host-1", label: "private-host-label", kinds: ["pi"] }] });
  const expected = { ownKinds: ["pi", "claude"], hosts: [{ id: "host-1", kinds: ["pi"] }] };
  const envelope = tracked();
  assert.deepEqual(projectClaudeManagedToolResult("SessionHosts", snapshot, false, envelope.lost), expected);
  assert.equal(envelope.value, true, "the dropped saved label is disclosed as an omission");
  // Claude 2.1.340 delivers that structuredContent as one JSON document instead.
  const delivered = tracked();
  assert.deepEqual(projectClaudeManagedToolResult("SessionHosts", JSON.stringify(snapshot.structuredContent), false, delivered.lost), expected);
  assert.equal(delivered.value, true);
  // The prose text form embeds saved labels; it is never summarized, only named.
  const prose = tracked();
  const text = (snapshot.content as Array<{ text: string }>)[0]!.text;
  assert.match(text, /private-host-label/);
  assert.equal(projectClaudeManagedToolResult("SessionHosts", [{ type: "text", text }], false, prose.lost), undefined);
  assert.equal(projectClaudeManagedToolResult("SessionHosts", text, false, prose.lost), undefined);
  assert.equal(projectClaudeManagedToolResult("SessionHosts", { content: snapshot.content }, false, prose.lost), undefined);
  assert.equal(prose.value, true);

  for (const response of [[{ type: "image", data: "AAAA" }], [], { content: "x" }, 7, undefined]) {
    const flag = tracked();
    assert.equal(projectClaudeManagedToolResult("SubtasksInspect", response, false, flag.lost), undefined);
    assert.equal(flag.value, true);
  }
});

function observation(toolName: string, edges: "payload" | "identity" = "payload"): NativeReviewToolObservation {
  const toolId = "toolu_x";
  return edges === "identity"
    ? { sessionId: "s", turnId: "p", toolId, incomplete: true, result: claudeReviewIdentityEvidence(toolName, toolId, true) }
    : { sessionId: "s", turnId: "p", toolId,
      call: { phase: "tool_call", toolName, adapter: "claude-cli", observationId: toolId, summary: "{}", detail: "{}", candidatePaths: [], riskSignals: [] },
      result: { phase: "tool_result", toolName, adapter: "claude-cli", observationId: toolId, summary: "ok", detail: "ok", candidatePaths: [], riskSignals: [], isError: false } };
}

test("#961: the host keeps a managed payload only for its own exact server name", () => {
  const own = observation(`mcp__${SERVER}__SubtasksMarkClean`);
  assert.equal(restrictClaudeReviewManagedEvidence(own, SERVER), own);
  const foreignServer = `pi_review_gate_${"f".repeat(32)}`;
  for (const serverName of [foreignServer, undefined]) {
    const restricted = restrictClaudeReviewManagedEvidence(own, serverName);
    assert.deepEqual(restricted, {
      sessionId: "s", turnId: "p", toolId: "toolu_x", incomplete: true,
      result: claudeReviewIdentityEvidence(own.call!.toolName, "toolu_x", false),
    }, "only the observed outcome survives; the dropped start stays absent");
  }
  const builtIn = observation("Bash");
  assert.equal(restrictClaudeReviewManagedEvidence(builtIn, undefined), builtIn);
  const identity = observation(`mcp__${foreignServer}__SubtasksMarkClean`, "identity");
  assert.equal(restrictClaudeReviewManagedEvidence(identity, SERVER), identity);
});

test("#1260: child scope is envelope-only on the wire and through managed restriction", () => {
  const named = { ...observation("Bash", "identity"), childAgentId: "child-1" };
  const line = encodeNativeReviewToolObservation(BOOTSTRAP, named);
  assert.ok(line);
  const decoded = decodeNativeReviewClientFrame(line);
  assert.equal(decoded?.kind, "observation");
  if (decoded?.kind === "observation") {
    assert.equal(decoded.frame.childAgentId, "child-1");
    assert.equal(Object.hasOwn(decoded.frame.result ?? {}, "childAgentId"), false);
    assert.deepEqual(redactNativeReviewToolObservation(decoded.frame), named);
  }

  const fallback = { sessionId: "s", turnId: "p", toolId: "toolu_fallback", childAgentId: "child-gap", incomplete: true };
  const fallbackLine = encodeNativeReviewToolObservation(BOOTSTRAP, fallback);
  assert.ok(fallbackLine);
  const fallbackDecoded = decodeNativeReviewClientFrame(fallbackLine);
  assert.equal(fallbackDecoded?.kind, "observation");
  if (fallbackDecoded?.kind === "observation") {
    assert.equal(fallbackDecoded.frame.childAgentId, "child-gap");
    assert.equal(fallbackDecoded.frame.call, undefined);
    assert.equal(fallbackDecoded.frame.result, undefined);
  }

  const legacyEdge = { ...named, result: { ...named.result!, childAgentId: "child-1" } } as unknown as NativeReviewToolObservation;
  assert.equal(encodeNativeReviewToolObservation(BOOTSTRAP, legacyEdge), undefined);
  const wire = JSON.parse(line) as { result: Record<string, unknown> };
  wire.result.childAgentId = "child-1";
  assert.equal(decodeNativeReviewClientFrame(JSON.stringify(wire)), undefined);

  const managed = { ...observation(`mcp__${SERVER}__SubtasksMarkClean`), childAgentId: "child-2" };
  const restricted = restrictClaudeReviewManagedEvidence(managed, "pi_review_gate_ffffffff");
  assert.equal(restricted.childAgentId, "child-2");
  assert.equal(Object.hasOwn(restricted.result ?? {}, "childAgentId"), false);
});

test("#961: identity-only edges cross the wire only as incomplete, canonical, redaction-stable identities", () => {
  const named = observation("mcp__probe_echo__Echo", "identity");
  const line = encodeNativeReviewToolObservation(BOOTSTRAP, named);
  assert.ok(line);
  const decoded = decodeNativeReviewClientFrame(line);
  assert.equal(decoded?.kind, "observation");
  const delivered = decoded?.kind === "observation" ? redactNativeReviewToolObservation(decoded.frame) : undefined;
  assert.deepEqual(delivered, named);
  assert.equal(isClaudeReviewIdentityEvidence(named.result), true);
  assert.equal(isClaudeReviewIdentityEvidence({ ...named.result, detail: "x" }), false);
  assert.equal(isClaudeReviewIdentityEvidence({ ...named.result, isError: false }), false, "summary must match the outcome");
  // There is no identity-only start: a call-phase identity is not an identity edge and cannot cross the wire.
  const pretendStart = { ...named.result!, phase: "tool_call" as const };
  assert.equal(isClaudeReviewIdentityEvidence(pretendStart), false);
  assert.equal(encodeNativeReviewToolObservation(BOOTSTRAP, { ...named, call: pretendStart }), undefined);

  assert.equal(encodeNativeReviewToolObservation(BOOTSTRAP, { ...named, incomplete: undefined }), undefined, "never complete");
  for (const toolName of ["mcp.x:sk-abcdefghijklmnop", "has space", "x".repeat(201), "mcp__x__tool/1"]) {
    const bad = observation(toolName, "identity");
    assert.equal(encodeNativeReviewToolObservation(BOOTSTRAP, bad), undefined, toolName);
  }
  // Third-party MCP has a bounded payload projection now. An unsupported
  // tool outside that family still cannot smuggle a payload edge.
  assert.ok(encodeNativeReviewToolObservation(BOOTSTRAP, observation("mcp__probe_echo__Echo")));
  assert.equal(encodeNativeReviewToolObservation(BOOTSTRAP, observation("UnsupportedTool")), undefined);
});

test("#961: the evidence digest names uncaptured calls and guides corroboration only when they exist", () => {
  const state = createEvidenceState();
  const push = (event: Omit<EvidenceEvent, "sequence">) => state.events.push({ ...event, sequence: state.nextSequence++ });
  push({ phase: "tool_call", toolName: "Bash", adapter: "claude-cli", observationId: "toolu_a", summary: "ls", detail: "ls", candidatePaths: [], riskSignals: [] });
  const plain = renderEvidenceMarkdown(buildEvidenceBundle(state, []));
  assert.doesNotMatch(plain, /Uncaptured tool payloads/);

  const tool = `mcp__${SERVER}__SubtasksMarkClean`;
  push(claudeReviewIdentityEvidence(tool, "toolu_b", false));
  push(claudeReviewIdentityEvidence("ToolSearch", "toolu_c", true));
  assert.equal(state.events.filter(isUncapturedToolEvidence).length, 2);
  const markdown = renderEvidenceMarkdown(buildEvidenceBundle(state, []));
  assert.match(markdown, /### Uncaptured tool payloads/);
  assert.match(markdown, /claim to corroborate, not missing work/);
  assert.ok(markdown.includes(`- ${tool} id=toolu_b: outcome success`));
  assert.ok(markdown.includes("- ToolSearch id=toolu_c: outcome failure"));
  assert.match(markdown, /#3 tool_result claude-cli\/ToolSearch id=toolu_c ERROR risks=tool_result_error: \[payload not captured; identity only; outcome failure\]/);
});
