/**
 * #857: the SessionSpawn explicit clone contract on the Pi and managed native
 * surfaces: shared protocol parsing, the canonical Pi tool registration, the
 * managed native session-tool delegate (Claude and Codex lanes), the native
 * lane's startup discovery catalog, and review evidence privacy (Pi, Claude,
 * and the shared native projector Codex uses).
 *
 * EVIDENCE SCOPE: real canonical definitions, parsers, delegate, and catalog
 * builders. Lane contexts and capabilities are synthetic in-memory fixtures;
 * no reporter socket, broker, InstanceManager, Main, Git, or provider runs
 * here (the broker and reporter suites cover the wire paths).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  hasSessionSpawnCloneWorkspace,
  hasSessionSpawnCreateWorkspace,
  parseSessionSpawnOutcome,
  parseSpawnAck,
  parseSpawnRequest,
  requiresRoutedSessionSpawn,
  sessionSpawnCloneFailure,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "../src/session-host/protocol";
import {
  SESSION_SPAWN_CLONE_WORKSPACE_GUIDANCE,
  parseSessionSpawnInput,
  registerSessionSpawnTool,
  sessionSpawnResult,
  sessionSpawnToolMetadata,
  sessionSpawnToolSchema,
  SESSION_SPAWN_TOOL_NAME,
} from "../src/session-host/spawn-tool";
import type { SessionHostSpawnCapability } from "../src/session-host/spawn-capability";
import { createNativeSessionToolDelegate, type NativeSessionToolHostResolver } from "../src/session-host/native-session-tool-delegate";
import { nativeSessionToolPreProofTools } from "../src/session-host/native-managed-host-lane";
import { projectClaudeManagedToolInput } from "../src/session-host/native-review-managed-evidence";
import type { NativeMcpLaneContext, NativeMcpLaneRunScope } from "../src/session-host/instances";
import { cloneFailureNotice, type CloneFailureReason } from "../src/session-host/workspace-creation";
import {
  SESSION_SPAWN_WITHHELD_CLONE,
  isSessionSpawnToolName,
  redactSessionSpawnToolInput,
} from "../src/session-host/spawn-evidence";
import {
  createEvidenceState,
  projectObservedToolEvidence,
  recordObservedToolEventEvidence,
  recordToolCallEvidence,
  recordToolResultEvidence,
} from "../src/evidence";

const VALID = { workspace: "/destination/new", title: "Child", prompt: "Start." };
const CLONE = Object.freeze({ clone: Object.freeze({ url: "https://example.test/team/repo.git", branch: "v2.0.0" }) });
const REASONS: readonly CloneFailureReason[] = ["destination", "git", "timeout", "checkout", "cancelled"];
const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "a".repeat(64);
const MALFORMED_CLONES: readonly unknown[] = [
  { clone: { url: " https://example.test/r" } },
  { clone: { url: "https://example.test/r\n" } },
  { clone: { url: "file:///tmp/r" } },
  { clone: { url: "/tmp/r" } },
  { clone: { url: "ext::sh -c touch" } },
  { clone: { url: "https://user:secret@example.test/r" } },
  { clone: { url: "https://example.test/r", branch: "--upload-pack=x" } },
  { clone: { url: "https://example.test/r", branch: "" } },
  { clone: { url: "https://example.test/r", extra: true } },
  { clone: { url: "https://example.test/r" }, extra: true },
  { clone: { url: `https://example.test/${"x".repeat(2048)}` } },
  { clone: {} },
  { clone: "https://example.test/r" },
  {},
  "clone",
  null,
];

describe("#857 shared protocol", () => {
  it("frames carry the exact clone only in the routed family and refuse malformed clones", () => {
    const frame = {
      version: 1, instanceId: ID, generation: ID, token: TOKEN, requestId: ID, workspace: "/w", title: "t",
      payload: { name: `p-${"c".repeat(32)}.json`, size: 3, sha256: "b".repeat(64) },
    };
    const parsed = parseSpawnRequest({ ...frame, type: "spawn_routed_request", createWorkspace: { clone: { ...CLONE.clone } } });
    assert.deepEqual(parsed?.createWorkspace, CLONE);
    assert.equal(Object.isFrozen(parsed?.createWorkspace), true);
    assert.equal(parseSpawnRequest({ ...frame, type: "spawn_request", createWorkspace: CLONE }), undefined,
      "a legacy-family frame can never smuggle a clone");
    for (const bad of MALFORMED_CLONES) {
      assert.equal(parseSpawnRequest({ ...frame, type: "spawn_routed_request", createWorkspace: bad }), undefined, JSON.stringify(bad));
    }
    // Booleans keep their exact existing meaning.
    assert.equal(parseSpawnRequest({ ...frame, type: "spawn_routed_request", createWorkspace: true })?.createWorkspace, true);
    assert.equal(Object.hasOwn(parseSpawnRequest({ ...frame, type: "spawn_request", createWorkspace: false })!, "createWorkspace"), false);
    assert.equal(requiresRoutedSessionSpawn({ createWorkspace: CLONE }), true);
    assert.equal(hasSessionSpawnCreateWorkspace({ createWorkspace: CLONE }), true, "a clone needs creation support too");
    assert.equal(hasSessionSpawnCloneWorkspace({ createWorkspace: CLONE }), true);
    assert.equal(hasSessionSpawnCloneWorkspace({ createWorkspace: true }), false);
    assert.equal(hasSessionSpawnCloneWorkspace({ createWorkspace: { clone: { url: "file:///x" } } }), false);
  });

  it("acks admit a fixed reason only with failed, and never beside an address", () => {
    const ack = { version: 1, type: "spawn_result", instanceId: ID, generation: ID, requestId: ID };
    for (const reason of REASONS) {
      assert.equal(parseSpawnAck({ ...ack, outcome: "failed", cloneFailure: reason })?.cloneFailure, reason);
    }
    assert.equal(parseSpawnAck({ ...ack, outcome: "started", cloneFailure: "git" }), undefined);
    assert.equal(parseSpawnAck({ ...ack, outcome: "unknown", cloneFailure: "git" }), undefined);
    assert.equal(parseSpawnAck({ ...ack, outcome: "failed", cloneFailure: "fatal: repository not found" }), undefined);
    assert.equal(Object.hasOwn(parseSpawnAck({ ...ack, outcome: "failed" })!, "cloneFailure"), false, "the legacy ack is unchanged");
  });

  it("outcomes admit a clone reason only for clone requests, and never lose the outcome", () => {
    for (const reason of REASONS) {
      const failure = { outcome: "failed", cloneFailure: reason };
      assert.deepEqual(parseSessionSpawnOutcome(failure, { clone: true }), failure);
      assert.equal(parseSessionSpawnOutcome(failure), "failed", "an unrequested reason is the plain definite failure");
    }
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed", cloneFailure: "git", path: "/home/x" }, { clone: true }), "failed");
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed", cloneFailure: "other" }, { clone: true }), "failed");
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed" }, { clone: true }), "failed");
    assert.equal(parseSessionSpawnOutcome({ outcome: "unknown", cloneFailure: "git" }, { clone: true }), undefined);
    for (const plain of ["started", "failed", "unknown"] as const) assert.equal(parseSessionSpawnOutcome(plain, { clone: true }), plain);
    const started: SessionSpawnOutcome = { outcome: "started", address: { hostId: `h_${"a".repeat(43)}`, sessionId: `s_${"b".repeat(43)}` } };
    assert.deepEqual(parseSessionSpawnOutcome(started, { clone: true }), started);
    // Existing callers keep `address` access on every object form.
    const failed: SessionSpawnOutcome = { outcome: "failed", cloneFailure: "git" };
    assert.equal(typeof failed === "object" ? failed.address : undefined, undefined);
    assert.equal(sessionSpawnCloneFailure(failed), "git");
    assert.equal(sessionSpawnCloneFailure(started), undefined);
  });
});

describe("#857 canonical Pi tool", () => {
  it("parses the exact clone immutably and rejects every malformed or trimmed form", () => {
    const parsed = parseSessionSpawnInput({ ...VALID, createWorkspace: { clone: { ...CLONE.clone } } });
    assert.deepEqual(parsed, { ...VALID, createWorkspace: CLONE });
    assert.equal(Object.isFrozen(parsed.createWorkspace), true);
    assert.deepEqual(parseSessionSpawnInput({ ...VALID, createWorkspace: { clone: { url: "git@example.test:team/repo.git" } } }).createWorkspace,
      { clone: { url: "git@example.test:team/repo.git" } }, "an omitted branch stays omitted");
    for (const bad of MALFORMED_CLONES) {
      assert.throws(() => parseSessionSpawnInput({ ...VALID, createWorkspace: bad }), /createWorkspace must be a boolean or exactly/,
        JSON.stringify(bad));
    }
    let reads = 0;
    const computed = { ...VALID, get createWorkspace() { return ++reads === 1 ? CLONE : false; } };
    assert.throws(() => parseSessionSpawnInput(computed), /createWorkspace/);
    assert.equal(reads, 0);
    const hidden = Object.defineProperty({ ...VALID }, "createWorkspace", { value: CLONE });
    assert.throws(() => parseSessionSpawnInput(hidden), /createWorkspace/);
    assert.deepEqual(parseSessionSpawnInput({ ...VALID, createWorkspace: false }), VALID);
    assert.deepEqual(parseSessionSpawnInput({ ...VALID, createWorkspace: true }), { ...VALID, createWorkspace: true });
  });

  it("advertises clone only with clone beside creation, keeping every no-clone schema and text unchanged", () => {
    const legacy = sessionSpawnToolMetadata({ titleColumns: 30, routing: true, createWorkspace: true });
    const cloneWithoutCreate = sessionSpawnToolMetadata({ titleColumns: 30, routing: true, cloneWorkspace: true });
    const cloneWithoutRouting = sessionSpawnToolMetadata({ titleColumns: 30, createWorkspace: true, cloneWorkspace: true });
    assert.deepEqual(cloneWithoutCreate, sessionSpawnToolMetadata({ titleColumns: 30, routing: true }));
    assert.deepEqual(cloneWithoutRouting, sessionSpawnToolMetadata({ titleColumns: 30 }));
    assert.deepEqual(sessionSpawnToolMetadata({ titleColumns: 30, routing: true, createWorkspace: true, cloneWorkspace: false }), legacy);
    assert.equal(JSON.stringify(legacy).includes("clone request"), false);
    const declared = sessionSpawnToolMetadata({ titleColumns: 30, routing: true, createWorkspace: true, cloneWorkspace: true })!;
    const property = (declared.parameters.properties as Record<string, Record<string, unknown>>).createWorkspace!;
    const [booleanForm, objectForm] = property.anyOf as Array<Record<string, unknown>>;
    assert.deepEqual(booleanForm, { type: "boolean" });
    assert.equal(objectForm!.additionalProperties, false);
    assert.deepEqual(objectForm!.required, ["clone"]);
    const cloneSchema = (objectForm!.properties as Record<string, Record<string, unknown>>).clone!;
    assert.equal(cloneSchema.additionalProperties, false);
    assert.deepEqual(cloneSchema.required, ["url"]);
    assert.match(String(property.description), /new or empty/);
    assert.ok(declared.promptGuidelines.includes(`SessionSpawn clone: ${SESSION_SPAWN_CLONE_WORKSPACE_GUIDANCE}`));
    assert.doesNotMatch(declared.description, /does not create worktrees, clones, or branches/, "clone wording is truthful");
    assert.deepEqual(sessionSpawnToolSchema(30, { routing: true, createWorkspace: true }),
      sessionSpawnToolSchema(30, { routing: true, createWorkspace: true, cloneWorkspace: false }));
  });

  it("the registered Pi tool refuses an unsupported clone before any effect and forwards a declared clone exactly", async () => {
    const register = (capability: Partial<SessionHostSpawnCapability>) => {
      const tools: Record<string, unknown>[] = [];
      assert.equal(registerSessionSpawnTool({ registerTool: (tool: Record<string, unknown>) => tools.push(tool) },
        { titleColumns: 30, ...capability } as SessionHostSpawnCapability), true);
      return tools[0] as { parameters: { properties: Record<string, Record<string, unknown>> }; execute: (id: string, params: unknown) => Promise<Record<string, unknown>> };
    };
    const calls: SessionSpawnInput[] = [];
    let answer: SessionSpawnOutcome = "started";
    const spawn = async (input: SessionSpawnInput) => { calls.push(input); return answer; };
    for (const unsupported of [{ routing: true, createWorkspace: true }, { routing: true, cloneWorkspace: true }, { routing: true }]) {
      const tool = register({ ...unsupported, spawn });
      assert.equal(tool.parameters.properties.createWorkspace?.anyOf, undefined);
      await assert.rejects(tool.execute("id", { ...VALID, createWorkspace: CLONE }), /clone is not available.*nothing was started/);
    }
    assert.deepEqual(calls, [], "never dropped, never downgraded to a plain creation");

    const tool = register({ routing: true, createWorkspace: true, cloneWorkspace: true, spawn });
    assert.ok(Array.isArray(tool.parameters.properties.createWorkspace?.anyOf));
    for (const reason of REASONS) {
      answer = { outcome: "failed", cloneFailure: reason };
      const result = await tool.execute("id", { ...VALID, createWorkspace: CLONE });
      assert.deepEqual(result.structuredContent, { outcome: "failed", cloneFailure: reason });
      assert.deepEqual(result.details, { outcome: "failed", cloneFailure: reason });
      assert.equal((result.content as Array<{ text: string }>)[0]!.text, cloneFailureNotice(reason));
    }
    assert.deepEqual(calls.at(-1), { ...VALID, createWorkspace: CLONE });
    // A finished clone whose launch failed: the fixed sanitized advice, no reason.
    answer = "failed";
    const launchFailed = await tool.execute("id", { ...VALID, createWorkspace: CLONE });
    assert.match((launchFailed.content as Array<{ text: string }>)[0]!.text, /finished clone is kept.*inspect it before retrying/);
    answer = "unknown";
    assert.match(((await tool.execute("id", { ...VALID, createWorkspace: CLONE })).content as Array<{ text: string }>)[0]!.text,
      /may exist at the destination; inspect it/);
    // A reason answering a non-clone request is the plain failure with the unchanged text.
    answer = { outcome: "failed", cloneFailure: "git" };
    const plain = await tool.execute("id", { ...VALID, createWorkspace: true });
    assert.deepEqual(plain, sessionSpawnResult("failed"));
  });
});

/* -------------------------------------------- managed native delegate */

function lane(backend: "claude" | "codex"): NativeMcpLaneContext {
  const controller = new AbortController();
  const run: NativeMcpLaneRunScope = Object.freeze({ signal: controller.signal, isCurrent: () => true }) as never;
  return Object.freeze({
    rowId: `row-${backend}`, backend, workspace: "/workspace", conversationId: `conversation-${backend}`,
    signal: controller.signal, isCurrent: () => true, run,
  }) as NativeMcpLaneContext;
}

function resolverFor(capability: SessionHostSpawnCapability): NativeSessionToolHostResolver {
  return (context) => ({
    owner: {
      rowId: context.rowId, backend: context.backend, workspace: context.workspace,
      conversationId: context.conversationId, run: context.run as NativeMcpLaneRunScope,
    },
    capability,
  });
}

for (const backend of ["claude", "codex"] as const) {
  describe(`#857 managed ${backend} SessionSpawn delegate`, () => {
    it("lists and serves clone only with the declared capability and relays fixed reasons exactly", async () => {
      const calls: SessionSpawnInput[] = [];
      let answer: SessionSpawnOutcome = { outcome: "failed", cloneFailure: "destination" };
      const base = {
        titleColumns: 30, routing: true as const,
        spawn: async (input: SessionSpawnInput) => { calls.push(input); return answer; },
      };
      const context = lane(backend);
      const schemaOf = async (capability: SessionHostSpawnCapability) => {
        const tools = await createNativeSessionToolDelegate({ resolveHost: resolverFor(capability) }).listTools(context);
        const spawn = tools.find((tool) => tool.name === "SessionSpawn")!;
        return (spawn.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties.createWorkspace;
      };
      // Clone without creation, or no clone, is not described or served.
      for (const undeclared of [{ ...base, createWorkspace: true }, { ...base, cloneWorkspace: true }]) {
        assert.equal((await schemaOf(undeclared))?.anyOf, undefined);
        const delegate = createNativeSessionToolDelegate({ resolveHost: resolverFor(undeclared) });
        const refused = await delegate.callTool(context, { name: "SessionSpawn", arguments: { ...VALID, createWorkspace: CLONE } } as never);
        assert.equal(refused?.isError, true);
        assert.match(String(refused!.content[0]!.text), /clone is not available.*nothing was started/);
      }
      assert.deepEqual(calls, []);

      const declared = { ...base, createWorkspace: true, cloneWorkspace: true };
      assert.ok(Array.isArray((await schemaOf(declared))?.anyOf));
      const delegate = createNativeSessionToolDelegate({ resolveHost: resolverFor(declared) });
      const failed = await delegate.callTool(context, { name: "SessionSpawn", arguments: { ...VALID, createWorkspace: { clone: { ...CLONE.clone } } } } as never);
      assert.deepEqual(failed?.structuredContent, { outcome: "failed", cloneFailure: "destination" });
      assert.equal(failed?.isError, false, "a definite clone failure is a contract result, not a transport error");
      assert.deepEqual(calls, [{ ...VALID, createWorkspace: CLONE }], "the exact clone reached the capability once");

      // Malformed clones are canonical refusals and never reach the capability.
      for (const bad of MALFORMED_CLONES.slice(0, 4)) {
        const refused = await delegate.callTool(context, { name: "SessionSpawn", arguments: { ...VALID, createWorkspace: bad } } as never);
        assert.equal(refused?.isError, true);
      }
      assert.equal(calls.length, 1);

      // Booleans and legacy calls keep their behaviour.
      answer = "started";
      const created = await delegate.callTool(context, { name: "SessionSpawn", arguments: { ...VALID, createWorkspace: true } } as never);
      assert.equal(created?.isError, false);
      const existing = await delegate.callTool(context, { name: "SessionSpawn", arguments: VALID } as never);
      assert.equal(existing?.isError, false);
      assert.deepEqual(calls.slice(1), [{ ...VALID, createWorkspace: true }, VALID]);
    });
  });
}

describe("#857 native lane startup catalog", () => {
  it("describes clone early only from the clone fact beside creation", () => {
    const spawnSchema = (facts: Parameters<typeof nativeSessionToolPreProofTools>[0]) => {
      const spawn = nativeSessionToolPreProofTools(facts).find((tool) => tool.name === "SessionSpawn")!;
      return spawn.inputSchema as { properties: Record<string, Record<string, unknown>> };
    };
    const legacy = spawnSchema({ titleColumns: 33, inspection: true, createWorkspace: true });
    assert.equal(legacy.properties.createWorkspace?.type, "boolean");
    assert.deepEqual(spawnSchema({ titleColumns: 33, inspection: true, createWorkspace: true, cloneWorkspace: false }), legacy);
    assert.deepEqual(spawnSchema({ titleColumns: 33, inspection: true, createWorkspace: false, cloneWorkspace: true }),
      spawnSchema({ titleColumns: 33, inspection: true, createWorkspace: false }), "clone never stands without creation");
    const declared = spawnSchema({ titleColumns: 33, inspection: true, createWorkspace: true, cloneWorkspace: true });
    assert.ok(Array.isArray(declared.properties.createWorkspace?.anyOf));
  });
});

describe("#857 review evidence never keeps a clone's repository, branch, or destination", () => {
  const PRIVATE_URL = "https://git.private-corp.example/secret-team/payroll-service.git";
  const PRIVATE_BRANCH = "release/payroll-2026";
  const DESTINATION = "/srv/private-corp/payroll-checkout";
  const PRIVATE = /private-corp|payroll|secret-team/;
  const CLONE_ARGS = Object.freeze({ ...VALID, workspace: DESTINATION, createWorkspace: { clone: { url: PRIVATE_URL, branch: PRIVATE_BRANCH } } });
  const tracked = () => { const flag = { value: false, lost: () => { flag.value = true; } }; return flag; };

  it("the shared redaction withholds only clone (non-boolean) requests and is pinned to the canonical name", () => {
    assert.equal(isSessionSpawnToolName(SESSION_SPAWN_TOOL_NAME), true);
    assert.equal(isSessionSpawnToolName("mcp__pi_review_gate_x__SessionSpawn"), true);
    assert.equal(isSessionSpawnToolName("SessionSend"), false);
    const { workspace: _w, createWorkspace: _c, ...rest } = CLONE_ARGS;
    assert.deepEqual(redactSessionSpawnToolInput("SessionSpawn", { ...CLONE_ARGS }), { ...rest, createWorkspace: SESSION_SPAWN_WITHHELD_CLONE });
    assert.deepEqual(redactSessionSpawnToolInput("SessionSpawn", { ...VALID, createWorkspace: "https://x.example/r" }),
      { title: VALID.title, prompt: VALID.prompt, createWorkspace: SESSION_SPAWN_WITHHELD_CLONE }, "a malformed value is withheld too");
    for (const unchanged of [{ ...VALID }, { ...VALID, createWorkspace: true }, { ...VALID, createWorkspace: false }]) {
      assert.equal(redactSessionSpawnToolInput("SessionSpawn", unchanged), unchanged, "absent and boolean inputs are the same object");
    }
    const other = { ...CLONE_ARGS };
    assert.equal(redactSessionSpawnToolInput("SubtasksStart", other), other);
  });

  it("the Claude managed projection keeps booleans exactly and only a marker for a clone", () => {
    for (const value of [true, false]) {
      const flag = tracked();
      assert.deepEqual(projectClaudeManagedToolInput("SessionSpawn", { ...VALID, createWorkspace: value }, flag.lost), { ...VALID, createWorkspace: value });
      assert.equal(flag.value, false);
    }
    const absent = tracked();
    assert.deepEqual(projectClaudeManagedToolInput("SessionSpawn", { ...VALID }, absent.lost), VALID);
    assert.equal(absent.value, false);
    for (const bad of [CLONE_ARGS.createWorkspace, ...MALFORMED_CLONES.filter((value) => value !== null)]) {
      const flag = tracked();
      const projected = projectClaudeManagedToolInput("SessionSpawn", { ...VALID, workspace: DESTINATION, createWorkspace: bad }, flag.lost);
      assert.deepEqual(projected, { title: VALID.title, prompt: VALID.prompt, createWorkspace: SESSION_SPAWN_WITHHELD_CLONE }, JSON.stringify(bad));
      assert.equal(flag.value, true, "the observation is marked incomplete");
      assert.doesNotMatch(JSON.stringify(projected), PRIVATE);
    }
    // The shared projector receives the Claude projection and renders no private value.
    const projected = projectClaudeManagedToolInput("SessionSpawn", { ...CLONE_ARGS }, () => undefined)!;
    const { event } = projectObservedToolEvidence({ stage: "start", toolName: "mcp__pi_review_gate_x__SessionSpawn", adapter: "claude-test", toolInput: projected });
    assert.doesNotMatch(JSON.stringify(event), PRIVATE);
    assert.match(String(event.detail), /clone request withheld/);
  });

  it("Pi evidence (call and wrapped result) renders no private value and leaves the delivered arguments untouched", async () => {
    const state = createEvidenceState();
    const delivered = structuredClone(CLONE_ARGS) as Record<string, unknown>;
    await recordToolCallEvidence({
      state, cwd: "/nonexistent-clone-fixture", toolName: SESSION_SPAWN_TOOL_NAME, toolInput: delivered,
      snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 4096 },
    });
    const result = sessionSpawnResult({ outcome: "failed", cloneFailure: "git" }, { clone: true });
    recordToolResultEvidence({ state, toolName: SESSION_SPAWN_TOOL_NAME, toolInput: delivered,
      result: { toolCallId: "pi-1", input: structuredClone(CLONE_ARGS), ...result }, isError: false });
    recordObservedToolEventEvidence({ state, cwd: "/nonexistent-clone-fixture", selectedRoot: "/nonexistent-clone-fixture",
      adapter: "fixture", stage: "start", toolName: SESSION_SPAWN_TOOL_NAME, toolInput: structuredClone(CLONE_ARGS) as Record<string, unknown> });
    assert.deepEqual(delivered, CLONE_ARGS, "the delivered payload itself is untouched");
    const rendered = JSON.stringify(state.events);
    assert.doesNotMatch(rendered, PRIVATE);
    assert.match(String(state.events[0]!.detail), /clone request withheld/);
    assert.match(rendered, /Git clone failed/, "the fixed outcome text stays evidence");
    assert.equal(state.candidates.size, 0, "a clone destination never becomes a candidate path");
    // A boolean creation keeps its existing evidence, destination included.
    const plain = createEvidenceState();
    await recordToolCallEvidence({
      state: plain, cwd: "/nonexistent-clone-fixture", toolName: SESSION_SPAWN_TOOL_NAME,
      toolInput: { ...VALID, workspace: DESTINATION, createWorkspace: true }, snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 4096 },
    });
    assert.match(String(plain.events[0]!.detail), /payroll-checkout/);
  });

  it("Pi result evidence withholds the clone under every hook argument alias in the JSON fallback", () => {
    for (const alias of ["input", "args", "arguments"] as const) {
      const state = createEvidenceState();
      recordToolResultEvidence({ state, toolName: SESSION_SPAWN_TOOL_NAME,
        result: { toolCallId: "pi-alias", [alias]: structuredClone(CLONE_ARGS), content: [] }, isError: false });
      const rendered = JSON.stringify(state.events);
      assert.doesNotMatch(rendered, PRIVATE, alias);
      assert.match(rendered, /clone request withheld/, `${alias}: the fallback keeps the marker`);
    }
    // A no-clone wrapped result keeps its existing evidence exactly (same object in).
    const plain = { toolCallId: "pi-plain", args: { ...VALID, createWorkspace: true }, content: [] };
    const a = createEvidenceState();
    const b = createEvidenceState();
    recordToolResultEvidence({ state: a, toolName: SESSION_SPAWN_TOOL_NAME, result: plain, isError: false });
    recordToolResultEvidence({ state: b, toolName: "SomeOtherTool", result: plain, isError: false });
    assert.equal(a.events[0]!.detail, b.events[0]!.detail);
  });

  it("the shared native projector (Codex and Claude names) withholds a raw clone for bare and MCP names", () => {
    for (const toolName of [SESSION_SPAWN_TOOL_NAME, "mcp__pi_review_gate_x__SessionSpawn"]) {
      const { event } = projectObservedToolEvidence({ stage: "start", toolName, adapter: "fixture", toolInput: { ...CLONE_ARGS } });
      assert.doesNotMatch(`${event.summary}\n${event.detail ?? ""}`, PRIVATE, toolName);
      assert.match(String(event.detail), /clone request withheld/);
      const end = projectObservedToolEvidence({ stage: "end", toolName, adapter: "fixture", result: { input: { ...CLONE_ARGS }, content: [] } });
      assert.doesNotMatch(JSON.stringify(end.event), PRIVATE, `${toolName} result`);
    }
  });
});
