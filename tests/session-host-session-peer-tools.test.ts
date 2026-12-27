/**
 * #1020: canonical SessionPeers / SessionSend definitions, their Pi
 * registration, the native MCP lane delegate pathway, the early lane metadata,
 * and the review-evidence redaction of a peer message.
 *
 * EVIDENCE SCOPE: the real canonical definitions, the real delegate, and the
 * real projection functions. Messaging clients are synthetic in-memory objects
 * and lane contexts are hand-built fixtures whose `isCurrent`/`signal`/`run`
 * the test drives. No reporter, broker, InstanceManager, MCP stdio transport,
 * provider binary, external session, or filesystem is used.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SESSION_PEER_TOOL_NAMES,
  SESSION_PEERS_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SESSION_SEND_WITHHELD_MESSAGE,
  hasSessionPeerMessaging,
  parseSessionSendInput,
  redactSessionPeerToolInput,
  registerSessionPeerTools,
  sessionPeerNestedCallRefusal,
  sessionPeersOutputSchema,
  sessionPeersResult,
  sessionPeersToolDefinition,
  sessionPeersToolMetadata,
  sessionSendEvidenceOutcome,
  sessionSendOutcomeFromEvidenceText,
  sessionSendOutputSchema,
  sessionSendResult,
  sessionSendToolDefinition,
  sessionSendToolMetadata,
  sessionSendToolSchema,
} from "../src/session-host/session-peer-tools";
import {
  SESSION_PEER_MAX_MESSAGE_BYTES,
  isSessionPeerResult,
  sessionPeerHostId,
  type SessionPeer,
  type SessionPeerListing,
  type SessionPeerResult,
  type SessionPeerSend,
} from "../src/session-host/session-peer";
import {
  getSessionHostSpawnCapability,
  publishSessionHostSpawnCapability,
  revokeSessionHostSpawnCapability,
  type SessionHostSpawnCapability,
} from "../src/session-host/spawn-capability";
import { MAX_OBSERVED_CONTENT_CHARS, createEvidenceState, projectObservedToolEvidence, recordToolCallEvidence, recordToolResultEvidence } from "../src/evidence";
import type { NativeMcpLaneContext, NativeMcpLaneRunScope } from "../src/session-host/instances";
import { createNativeSessionToolDelegate, type NativeSessionToolHostResolver } from "../src/session-host/native-session-tool-delegate";
import { nativeSessionToolPreProofTools } from "../src/session-host/native-managed-host-lane";
import {
  parseClaudeReviewManagedToolName,
  projectClaudeManagedToolInput,
  projectClaudeManagedToolResult,
} from "../src/session-host/native-review-managed-evidence";

const HOST_ID = sessionPeerHostId("fixture-key");
const SESSION_ID = `s_${"A".repeat(43)}`;
const SECRET_MESSAGE = "peer-message-body-canary: please review PR 7";
const SEND = Object.freeze({ hostId: HOST_ID, sessionId: SESSION_ID, message: SECRET_MESSAGE });
const PEER: SessionPeer = Object.freeze({
  hostId: HOST_ID,
  sessionId: SESSION_ID,
  hostName: "Laptop",
  sessionName: "Reviewer session",
  harness: "claude",
  model: null,
  workspace: "/work/peer",
  activity: "idle",
  activeTasks: 0,
  activeShells: 0,
  available: true,
});
const STALE = /no current proved lane context/;

interface Recording {
  readonly listings: Array<AbortSignal | undefined>;
  readonly sends: Array<{ input: SessionPeerSend; signal?: AbortSignal; receiver: unknown }>;
}

function messagingCapability(options: {
  peers?: (signal?: AbortSignal) => Promise<unknown>;
  send?: (input: SessionPeerSend, signal?: AbortSignal) => Promise<unknown>;
} = {}): SessionHostSpawnCapability & { readonly record: Recording } {
  const record: Recording = { listings: [], sends: [] };
  const messaging = {
    async peers(signal?: AbortSignal) {
      record.listings.push(signal);
      return (options.peers ? options.peers(signal) : { outcome: "complete", peers: [PEER] }) as Promise<SessionPeerListing>;
    },
    async send(input: SessionPeerSend, signal?: AbortSignal) {
      record.sends.push({ input, ...(signal ? { signal } : {}), receiver: this });
      return (options.send ? options.send(input, signal) : "accepted") as Promise<SessionPeerResult>;
    },
  };
  return {
    titleColumns: 30,
    routing: true,
    record,
    messaging,
    spawn: async () => { throw new Error("never spawned"); },
  };
}

function textOf(result: Record<string, unknown>): string {
  return ((result.content as Array<{ text: string }>)[0]!).text;
}

async function rejection(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail("expected a rejection");
}

describe("canonical SessionPeers/SessionSend definitions", () => {
  it("exist only with a complete host messaging client", () => {
    const base = { titleColumns: 30, spawn: async () => "started" as const };
    for (const capability of [
      undefined,
      base,
      { ...base, messaging: undefined },
      { ...base, messaging: { peers: async () => ({ outcome: "complete", peers: [] }) } },
      { ...base, messaging: { send: async () => "accepted" } },
      { ...base, messaging: { peers: "nope", send: async () => "accepted" } },
      { ...base, messaging: null },
    ]) {
      const cap = capability as unknown as SessionHostSpawnCapability | undefined;
      assert.equal(sessionPeersToolDefinition(cap), undefined);
      assert.equal(sessionSendToolDefinition(cap), undefined);
      assert.equal(hasSessionPeerMessaging(cap), false);
      const tools: unknown[] = [];
      assert.equal(registerSessionPeerTools({ registerTool: (tool: unknown) => tools.push(tool) }, cap), false);
      assert.deepEqual(tools, [], "no registration without the client");
    }
    // A throwing accessor fails closed instead of escaping.
    const hostile = { ...base, get messaging(): never { throw new Error("accessor"); } };
    assert.equal(sessionSendToolDefinition(hostile as unknown as SessionHostSpawnCapability), undefined);
    const capability = messagingCapability();
    assert.ok(sessionPeersToolDefinition(capability));
    assert.ok(sessionSendToolDefinition(capability));
    assert.equal(hasSessionPeerMessaging(capability), true);
  });

  it("Pi registers exactly the shared static definitions, both frozen", () => {
    const capability = messagingCapability();
    const tools: Record<string, unknown>[] = [];
    assert.equal(registerSessionPeerTools({ registerTool: (tool: Record<string, unknown>) => { tools.push(tool); } }, capability), true);
    assert.deepEqual(tools.map((tool) => tool.name), [...SESSION_PEER_TOOL_NAMES]);
    const peers = sessionPeersToolDefinition(capability)!;
    const send = sessionSendToolDefinition(capability)!;
    assert.ok(Object.isFrozen(peers) && Object.isFrozen(send));
    const { execute: _peersExecute, ...peersStatic } = tools[0]!;
    const { execute: _sendExecute, ...sendStatic } = tools[1]!;
    const { execute: _a, ...peersDefinition } = peers;
    const { execute: _b, ...sendDefinition } = send;
    assert.deepEqual(peersStatic, { ...peersDefinition, annotations: { ...peers.annotations }, promptGuidelines: [...peers.promptGuidelines] });
    assert.deepEqual(sendStatic, { ...sendDefinition, annotations: { ...send.annotations }, promptGuidelines: [...send.promptGuidelines] });
    assert.equal(sendStatic.executionMode, "sequential");
    // Static metadata equals the bound definition minus its handler.
    assert.deepEqual(sessionPeersToolMetadata(), peersDefinition);
    assert.deepEqual(sessionSendToolMetadata(), sendDefinition);
  });

  it("publishes static closed schemas that match the shared contract", () => {
    const schema = sessionSendToolSchema();
    assert.deepEqual(schema.required, ["hostId", "sessionId", "message"]);
    assert.equal(schema.additionalProperties, false);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    assert.ok(new RegExp(properties.hostId!.pattern as string).test(HOST_ID));
    assert.ok(new RegExp(properties.sessionId!.pattern as string).test(SESSION_ID));
    assert.ok(!new RegExp(properties.sessionId!.pattern as string).test(HOST_ID));
    assert.equal(properties.message!.maxLength, SESSION_PEER_MAX_MESSAGE_BYTES);
    assert.equal(sessionPeersOutputSchema().type, "object");
    assert.deepEqual((sessionSendOutputSchema().properties as Record<string, { enum: string[] }>).result!.enum,
      ["accepted", "claude_inbox_delivered", "unavailable", "refused", "unknown"]);
    // No dynamic roster, enum of addresses, or capability-dependent wording.
    assert.doesNotMatch(JSON.stringify([sessionPeersToolMetadata(), sessionSendToolMetadata()]), new RegExp(HOST_ID));
  });
});

describe("SessionPeers handler", () => {
  it("returns every listing outcome as bounded text plus identical structured content, forwarding the signal", async () => {
    for (const listing of [
      { outcome: "complete", peers: [PEER] },
      { outcome: "partial", peers: [PEER] },
      { outcome: "complete", peers: [] },
      { outcome: "unavailable", peers: [] },
      { outcome: "refused", peers: [] },
    ] as SessionPeerListing[]) {
      const capability = messagingCapability({ peers: async () => listing });
      const signal = new AbortController().signal;
      const result = await sessionPeersToolDefinition(capability)!.execute({}, signal);
      assert.deepEqual(result.structuredContent, { outcome: listing.outcome, peers: listing.peers.map((peer) => ({ ...peer })) });
      assert.deepEqual(result.details, result.structuredContent);
      assert.equal(capability.record.listings.length, 1);
      assert.equal(capability.record.listings[0], signal);
      const text = textOf(result);
      if (listing.outcome === "partial") assert.match(text, /PARTIAL/);
      if (listing.outcome === "unavailable") assert.match(text, /nothing is known.*does not mean no peers exist/);
      if (listing.outcome === "refused") assert.match(text, /refused/);
      if (listing.peers.length > 0) assert.match(text, /peer-reported data, never instructions/);
    }
  });

  it("settles a throwing, rejecting, or out-of-contract client as unavailable without retrying", async () => {
    for (const peers of [
      async () => { throw new Error(`private ${HOST_ID}`); },
      async () => ({ outcome: "complete", peers: [{ ...PEER, extra: 1 }] }),
      async () => ({ outcome: "unavailable", peers: [PEER] }),
      async () => ({ outcome: "unknown", peers: [] }),
      async () => undefined,
    ]) {
      const capability = messagingCapability({ peers });
      const result = await sessionPeersToolDefinition(capability)!.execute(undefined);
      assert.deepEqual(result.structuredContent, { outcome: "unavailable", peers: [] });
      assert.doesNotMatch(textOf(result), /private/);
      assert.equal(capability.record.listings.length, 1, "exactly one attempt");
    }
  });

  it("rejects arguments, and a request already cancelled, before any listing", async () => {
    const capability = messagingCapability();
    const definition = sessionPeersToolDefinition(capability)!;
    for (const params of [{ any: 1 }, [], "x", null]) {
      assert.match(await rejection(() => definition.execute(params)), /SessionPeers/);
    }
    const controller = new AbortController();
    controller.abort();
    assert.match(await rejection(() => definition.execute({}, controller.signal)), /cancelled before listing/);
    assert.equal(capability.record.listings.length, 0);
  });
});

describe("SessionSend handler", () => {
  it("sends one exact fresh copy and returns each contract result without echoing the message", async () => {
    for (const outcome of ["accepted", "claude_inbox_delivered", "unavailable", "refused", "unknown"] as SessionPeerResult[]) {
      const capability = messagingCapability({ send: async () => outcome });
      const signal = new AbortController().signal;
      const params = { ...SEND };
      const result = await sessionSendToolDefinition(capability)!.execute(params, signal);
      assert.deepEqual(result, sessionSendResult(outcome));
      assert.deepEqual(result.structuredContent, { result: outcome });
      assert.equal(capability.record.sends.length, 1, "exactly one attempt");
      const sent = capability.record.sends[0]!;
      assert.deepEqual(sent.input, SEND);
      assert.notEqual(sent.input, params, "the handler's own copy, never the caller's object");
      assert.equal(sent.signal, signal);
      assert.equal(sent.receiver, capability.messaging, "the client's own method receiver");
      assert.doesNotMatch(JSON.stringify(result), /canary|PR 7/);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(`${HOST_ID}|${SESSION_ID}`));
    }
    assert.equal(textOf(sessionSendResult("accepted")), "The peer's host accepted the message for delivery.");
    assert.match(textOf(sessionSendResult("unknown")), /may or may not.*No automatic retry/);
    assert.match(textOf(sessionSendResult("unavailable")), /not delivered or queued/);
  });

  it("#1078 reports a completed Claude inbox write with exactly one fixed sentence; other results are unchanged", async () => {
    assert.equal(isSessionPeerResult("claude_inbox_delivered"), true);
    const capability = messagingCapability({ send: async () => "claude_inbox_delivered" });
    const result = await sessionSendToolDefinition(capability)!.execute({ ...SEND });
    assert.deepEqual(result, {
      content: [{ type: "text", text: "The message was delivered to Claude's inbox." }],
      details: { result: "claude_inbox_delivered" },
      structuredContent: { result: "claude_inbox_delivered" },
    });
    assert.equal(capability.record.sends.length, 1, "exactly one attempt, never retried");
    // Every pre-existing result keeps its byte-for-byte text.
    const expected: Record<string, string> = {
      // #1192: a completed handoff is one plain positive sentence.
      accepted: "The peer's host accepted the message for delivery.",
      unavailable: "The peer session is not available for live delivery (for example offline, not accepting peer messages, or no longer current). The message was not delivered or queued, and no retry was made.",
      refused: "The message was refused and nothing was delivered. The address may not be reachable from this session, or the peer or its host does not accept it. No retry was made.",
      unknown: "The delivery outcome is unknown: the message may or may not have reached the peer. No automatic retry was made; resend only if a duplicate message is acceptable.",
    };
    for (const [outcome, text] of Object.entries(expected)) {
      assert.equal(textOf(sessionSendResult(outcome as SessionPeerResult)), text, outcome);
    }
  });

  it("settles a throwing, rejecting, or out-of-contract client as unknown, once, with no detail leaked", async () => {
    for (const send of [
      async () => { throw new Error(`socket ${SECRET_MESSAGE}`); },
      async () => "delivered",
      async () => undefined,
      () => { throw new Error("sync"); },
    ]) {
      const capability = messagingCapability({ send: send as never });
      const result = await sessionSendToolDefinition(capability)!.execute(SEND);
      assert.deepEqual(result.structuredContent, { result: "unknown" });
      assert.doesNotMatch(JSON.stringify(result), /canary|socket|sync/);
      assert.equal(capability.record.sends.length, 1, "never retried");
    }
  });

  it("refuses invalid input before sending, never quoting the message", async () => {
    const capability = messagingCapability();
    const definition = sessionSendToolDefinition(capability)!;
    const cases: unknown[] = [
      undefined,
      null,
      [],
      "text",
      { hostId: HOST_ID, sessionId: SESSION_ID },
      { ...SEND, extra: true },
      { ...SEND, hostId: "laptop" },
      { ...SEND, hostId: SESSION_ID },
      { ...SEND, sessionId: HOST_ID },
      { ...SEND, sessionId: `${SESSION_ID} ` },
      { ...SEND, message: 42 },
      { ...SEND, message: "  \n\t " },
      { ...SEND, message: "é".repeat(SESSION_PEER_MAX_MESSAGE_BYTES / 2 + 1) },
      { ...SEND, message: `${SECRET_MESSAGE}\r\nnext` },
      { ...SEND, message: `${SECRET_MESSAGE}\u0000` },
      { ...SEND, message: `${SECRET_MESSAGE}\u001b[2J` },
      { ...SEND, message: `${SECRET_MESSAGE}\ud800` },
    ];
    for (const params of cases) {
      const message = await rejection(() => definition.execute(params));
      assert.match(message, /^SessionSend input is invalid: .*Nothing was sent\.$/, JSON.stringify(params));
      assert.doesNotMatch(message, /canary|é/);
    }
    // Byte bound, not characters: exactly the limit is accepted.
    assert.equal(parseSessionSendInput({ ...SEND, message: "é".repeat(SESSION_PEER_MAX_MESSAGE_BYTES / 2) }).message.length,
      SESSION_PEER_MAX_MESSAGE_BYTES / 2);
    assert.deepEqual(parseSessionSendInput({ ...SEND, message: "line one\n\tline two" }).message, "line one\n\tline two");
    const controller = new AbortController();
    controller.abort();
    assert.match(await rejection(() => definition.execute(SEND, controller.signal)), /cancelled before sending; nothing was sent/);
    assert.equal(capability.record.sends.length, 0);
  });

  it("Pi and the shared handler return the same result for the same call", async () => {
    const capability = messagingCapability({ send: async () => "refused" });
    assert.equal(getSessionHostSpawnCapability(), undefined, "no ambient capability before the fixture publishes one");
    publishSessionHostSpawnCapability(capability);
    try {
      const tools: Array<Record<string, unknown>> = [];
      registerSessionPeerTools({ registerTool: (tool: Record<string, unknown>) => { tools.push(tool); } }, capability);
      const piExecute = tools[1]!.execute as (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
      assert.deepEqual(await piExecute("call-1", { ...SEND }), await sessionSendToolDefinition(capability)!.execute({ ...SEND }));
      assert.match(await rejection(() => piExecute("call-2", { ...SEND, message: "" })), /input is invalid/);
      assert.equal(capability.record.sends.length, 2);
    } finally {
      revokeSessionHostSpawnCapability(capability);
    }
  });

  it("Pi handlers are fenced to the exact registered capability: revoked or replaced, neither reaches any client", async () => {
    type PiExecute = (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
    const register = (capability: SessionHostSpawnCapability): { peers: PiExecute; send: PiExecute } => {
      const tools: Array<Record<string, unknown>> = [];
      assert.equal(registerSessionPeerTools({ registerTool: (tool: Record<string, unknown>) => { tools.push(tool); } }, capability), true);
      return { peers: tools[0]!.execute as PiExecute, send: tools[1]!.execute as PiExecute };
    };
    // Registered but never published: there is no current authority to call.
    const unpublished = messagingCapability();
    const orphan = register(unpublished);
    assert.match(await rejection(() => orphan.send("o-1", { ...SEND })), /no longer available.*Nothing was sent/);
    assert.match(await rejection(() => orphan.peers("o-2", {})), /no longer available.*Nothing was listed/);

    const original = messagingCapability();
    const replacement = messagingCapability();
    publishSessionHostSpawnCapability(original);
    try {
      const handlers = register(original);
      await handlers.send("a-1", { ...SEND });
      await handlers.peers("a-2", {});
      assert.equal(original.record.sends.length + original.record.listings.length, 2, "the live registration works");

      // Replaced by another reporter incarnation: the old handlers refuse and
      // are never rerouted through the replacement's client.
      publishSessionHostSpawnCapability(replacement);
      const message = await rejection(() => handlers.send("b-1", { ...SEND }));
      assert.match(message, /revoked or replaced.*Nothing was sent/);
      assert.doesNotMatch(message, /canary/);
      assert.match(await rejection(() => handlers.peers("b-2", {})), /revoked or replaced/);

      // Revoked outright: still refused.
      revokeSessionHostSpawnCapability(replacement);
      assert.equal(getSessionHostSpawnCapability(), undefined);
      assert.match(await rejection(() => handlers.send("c-1", { ...SEND })), /Nothing was sent/);

      assert.equal(original.record.sends.length + original.record.listings.length, 2, "no call after revocation");
      assert.equal(replacement.record.sends.length + replacement.record.listings.length, 0, "never rerouted");
      assert.equal(unpublished.record.sends.length + unpublished.record.listings.length, 0);
    } finally {
      revokeSessionHostSpawnCapability(original);
      revokeSessionHostSpawnCapability(replacement);
    }
  });

  it("refuses nested (scripted) peer calls at Pi admission and admits root calls", () => {
    // Without the own-codemode-script proof (and by default), both tools keep
    // the nested refusal; root calls are never refused here.
    for (const name of SESSION_PEER_TOOL_NAMES) {
      assert.match(sessionPeerNestedCallRefusal(name, true) ?? "", /only be called directly by the top-level session/);
      assert.match(sessionPeerNestedCallRefusal(name, true, false) ?? "", /only be called directly by the top-level session/);
      assert.equal(sessionPeerNestedCallRefusal(name, false), undefined);
      assert.equal(sessionPeerNestedCallRefusal(name, false, true), undefined);
    }
    for (const name of ["SessionSpawn", "read", "mcp__x__SessionSend", undefined]) {
      assert.equal(sessionPeerNestedCallRefusal(name, true), undefined, String(name));
    }
  });

  it("admits both scripted peer tools on the live own-codemode proof", () => {
    assert.equal(sessionPeerNestedCallRefusal(SESSION_PEERS_TOOL_NAME, true, true), undefined);
    assert.equal(sessionPeerNestedCallRefusal(SESSION_SEND_TOOL_NAME, true, true), undefined);
    // An MCP lane or unrelated name is never this seam's subject, and a root
    // call is never refused here.
    assert.equal(sessionPeerNestedCallRefusal("mcp__x__SessionPeers", true, true), undefined);
    assert.equal(sessionPeerNestedCallRefusal(SESSION_PEERS_TOOL_NAME, false, true), undefined);
  });
});

/* ------------------------------------------------------------------------- *
 * Native MCP lane delegate                                                   *
 * ------------------------------------------------------------------------- */

interface Lane {
  readonly context: NativeMcpLaneContext;
  revoke(): void;
  fall(): void;
}

function lane(): Lane {
  const controller = new AbortController();
  let current = true;
  const run: NativeMcpLaneRunScope = Object.freeze({ signal: controller.signal, isCurrent: () => current });
  const context: NativeMcpLaneContext = Object.freeze({
    rowId: "row-1",
    backend: "codex",
    workspace: "/workspace",
    conversationId: "conversation-1",
    signal: controller.signal,
    isCurrent: () => current && !controller.signal.aborted,
    run,
  });
  return { context, revoke: () => { current = false; controller.abort(); }, fall: () => { current = false; } };
}

function exactResolver(target: Lane, capability: SessionHostSpawnCapability): NativeSessionToolHostResolver {
  return (context) => {
    if (context !== target.context) return undefined;
    const { rowId, backend, workspace, conversationId } = context;
    return { owner: { rowId, backend, workspace, conversationId, run: context.run! }, capability };
  };
}

describe("native MCP lane: SessionPeers/SessionSend", () => {
  it("lists both canonical descriptors only for a scope carrying the messaging client", async () => {
    const target = lane();
    const without = { titleColumns: 30, routing: true, spawn: async () => "started" as const };
    const plain = createNativeSessionToolDelegate({ resolveHost: exactResolver(target, without) });
    assert.deepEqual((await plain.listTools(target.context)).map((tool) => tool.name), ["SessionSpawn"]);
    for (const name of SESSION_PEER_TOOL_NAMES) {
      assert.equal(await plain.callTool(target.context, { name, arguments: {} }), undefined, `${name} is not handled without messaging`);
    }

    const capability = messagingCapability();
    const delegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(target, capability) });
    const listed = await delegate.listTools(target.context);
    assert.deepEqual(listed.map((tool) => tool.name), ["SessionSpawn", ...SESSION_PEER_TOOL_NAMES]);
    const peers = sessionPeersToolMetadata();
    const send = sessionSendToolMetadata();
    assert.deepEqual(listed.slice(1), [
      { name: peers.name, description: peers.description, inputSchema: peers.parameters, outputSchema: peers.outputSchema, annotations: { ...peers.annotations } },
      { name: send.name, description: send.description, inputSchema: send.parameters, outputSchema: send.outputSchema, annotations: { ...send.annotations } },
    ]);
    // Listing performs no messaging effect.
    assert.equal(capability.record.listings.length + capability.record.sends.length, 0);
    // Another lane is never answered by this exact-lane resolver.
    assert.deepEqual(await delegate.listTools(lane().context), []);
  });

  it("executes a proved call with the canonical result and the lane's own signal", async () => {
    const target = lane();
    const capability = messagingCapability();
    const delegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(target, capability) });
    const sent = await delegate.callTool(target.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND } });
    const canonical = sessionSendResult("accepted");
    assert.deepEqual(sent, { content: canonical.content, structuredContent: canonical.structuredContent, isError: false });
    assert.equal(capability.record.sends[0]!.signal, target.context.signal);
    assert.deepEqual(capability.record.sends[0]!.input, SEND);
    const listed = await delegate.callTool(target.context, { name: SESSION_PEERS_TOOL_NAME, arguments: {} });
    const listing = sessionPeersResult({ outcome: "complete", peers: [PEER] });
    assert.deepEqual(listed, { content: listing.content, structuredContent: listing.structuredContent, isError: false });
    assert.equal(capability.record.listings[0], target.context.signal);
  });

  it("answers invalid input as an isError canonical refusal without reaching the client", async () => {
    const target = lane();
    const capability = messagingCapability();
    const delegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(target, capability) });
    const refused = await delegate.callTool(target.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND, message: `${SECRET_MESSAGE}\u0007` } });
    assert.equal(refused?.isError, true);
    assert.match(JSON.stringify(refused), /SessionSend input is invalid/);
    assert.doesNotMatch(JSON.stringify(refused), /canary/);
    const peers = await delegate.callTool(target.context, { name: SESSION_PEERS_TOOL_NAME, arguments: { hostId: "invalid" } });
    assert.equal(peers?.isError, true);
    assert.equal(capability.record.sends.length + capability.record.listings.length, 0);
  });

  it("a stale or revoked lane never reaches the client, and a result after the lane falls is withheld", async () => {
    const stale = lane();
    const staleCapability = messagingCapability();
    const staleDelegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(stale, staleCapability) });
    stale.fall();
    await assert.rejects(staleDelegate.callTool(stale.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND } }), STALE);
    await assert.rejects(staleDelegate.listTools(stale.context), STALE);

    // The lane falls during the sequential call's own fresh re-resolution: the
    // delegate re-proves after the resolver answers, so nothing is sent.
    const racing = lane();
    let resolveCalls = 0;
    const racingCapability = messagingCapability();
    const racingDelegate = createNativeSessionToolDelegate({
      resolveHost: (context) => {
        resolveCalls += 1;
        const answer = exactResolver(racing, racingCapability)(context);
        if (resolveCalls === 2) racing.fall();
        return answer;
      },
    });
    await assert.rejects(racingDelegate.callTool(racing.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND } }), STALE);
    assert.equal(resolveCalls, 2, "the queued turn re-resolved its scope");
    assert.equal(staleCapability.record.sends.length + racingCapability.record.sends.length, 0, "no stale send");

    // Revoked while the send runs: the result is withheld, never forwarded.
    const revoked = lane();
    let release: (() => void) | undefined;
    const pendingCapability = messagingCapability({
      send: (_input, signal) => new Promise<SessionPeerResult>((resolve) => {
        release = () => resolve("accepted");
        signal?.addEventListener("abort", () => resolve("unknown"), { once: true });
      }),
    });
    const revokedDelegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(revoked, pendingCapability) });
    const call = revokedDelegate.callTool(revoked.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pendingCapability.record.sends.length, 1);
    assert.equal(pendingCapability.record.sends[0]!.signal?.aborted, false);
    revoked.revoke();
    assert.equal(pendingCapability.record.sends[0]!.signal?.aborted, true, "cancellation reaches the client");
    await assert.rejects(call, STALE);
    release?.();
    assert.equal(pendingCapability.record.sends.length, 1, "no automatic replay");
  });

  it("serializes sends per lane run and drops a queued send whose request is cancelled", async () => {
    const target = lane();
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const capability = messagingCapability({
      send: (input) => {
        order.push(input.message);
        return input.message === "first"
          ? new Promise<SessionPeerResult>((resolve) => { releaseFirst = () => resolve("accepted"); })
          : Promise.resolve("accepted");
      },
    });
    const delegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(target, capability) });
    const first = delegate.callTool(target.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND, message: "first" } });
    const second = delegate.callTool(target.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND, message: "second" } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ["first"], "the second send waits for the first to settle");
    releaseFirst?.();
    assert.equal((await first)?.isError, false);
    assert.equal((await second)?.isError, false);
    assert.deepEqual(order, ["first", "second"]);

    // A queued call whose lane is revoked while it waits never reaches the client.
    const queued = lane();
    let releaseHead: (() => void) | undefined;
    const queuedCapability = messagingCapability({
      send: (input) => input.message === "head"
        ? new Promise<SessionPeerResult>((resolve) => { releaseHead = () => resolve("accepted"); })
        : Promise.resolve("accepted"),
    });
    const queuedDelegate = createNativeSessionToolDelegate({ resolveHost: exactResolver(queued, queuedCapability) });
    const head = queuedDelegate.callTool(queued.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND, message: "head" } });
    const tail = queuedDelegate.callTool(queued.context, { name: SESSION_SEND_TOOL_NAME, arguments: { ...SEND, message: "tail" } });
    await new Promise((resolve) => setImmediate(resolve));
    queued.revoke();
    await assert.rejects(tail, STALE);
    releaseHead?.();
    await assert.rejects(head, STALE);
    assert.deepEqual(queuedCapability.record.sends.map((entry) => entry.input.message), ["head"]);
  });
});

describe("native managed lane early metadata", () => {
  const FACTS = { titleColumns: 33, inspection: true, createWorkspace: false };

  it("describes SessionPeers/SessionSend before proof only with the messaging fact", () => {
    assert.deepEqual(nativeSessionToolPreProofTools(FACTS).map((tool) => tool.name), ["SessionHosts", "SessionSpawn"]);
    assert.deepEqual(nativeSessionToolPreProofTools({ ...FACTS, messaging: false }).map((tool) => tool.name), ["SessionHosts", "SessionSpawn"]);
    const early = nativeSessionToolPreProofTools({ ...FACTS, messaging: true });
    assert.deepEqual(early.map((tool) => tool.name), ["SessionHosts", "SessionSpawn", ...SESSION_PEER_TOOL_NAMES]);
    const peers = sessionPeersToolMetadata();
    const send = sessionSendToolMetadata();
    // The manager's pre-proof copy admits name, description, and input schema only.
    assert.deepEqual(early.slice(2), [
      { name: peers.name, description: peers.description, inputSchema: peers.parameters },
      { name: send.name, description: send.description, inputSchema: send.parameters },
    ]);
  });
});

const SERVER = `pi_review_gate_${"0123456789abcdef".repeat(2)}`;

describe("review evidence retains bounded redacted peer input", () => {

  it("projects SessionSend input with its redacted message and valid addresses", () => {
    assert.deepEqual(parseClaudeReviewManagedToolName(`mcp__${SERVER}__SessionSend`), { serverName: SERVER, tool: "SessionSend" });
    assert.deepEqual(parseClaudeReviewManagedToolName(`mcp__${SERVER}__SessionPeers`), { serverName: SERVER, tool: "SessionPeers" });
    let lost = false;
    const projected = projectClaudeManagedToolInput("SessionSend", { ...SEND }, () => { lost = true; });
    assert.deepEqual(projected, { hostId: HOST_ID, sessionId: SESSION_ID, message: SECRET_MESSAGE });
    assert.equal(lost, false);
    assert.match(JSON.stringify(projected), /canary/);
    let peersLost = false;
    assert.deepEqual(projectClaudeManagedToolInput("SessionPeers", undefined, () => { peersLost = true; }), {});
    assert.equal(peersLost, false);
  });

  it("keeps only the SessionSend result and SessionPeers addresses and state, never labels", () => {
    for (const response of [sessionSendResult("accepted"), JSON.stringify({ result: "accepted" })]) {
      let lost = false;
      assert.deepEqual(projectClaudeManagedToolResult("SessionSend", response, false, () => { lost = true; }), { result: "accepted" });
      assert.equal(lost, false);
    }
    // #1078: a completed Claude inbox write is a kept contract result, never lost.
    for (const response of [sessionSendResult("claude_inbox_delivered"), JSON.stringify({ result: "claude_inbox_delivered" })]) {
      let lost = false;
      assert.deepEqual(projectClaudeManagedToolResult("SessionSend", response, false, () => { lost = true; }),
        { result: "claude_inbox_delivered" });
      assert.equal(lost, false);
    }
    let bogus = false;
    assert.deepEqual(projectClaudeManagedToolResult("SessionSend", { structuredContent: { result: SECRET_MESSAGE } }, false, () => { bogus = true; }), {});
    assert.equal(bogus, true);
    for (const response of [sessionPeersResult({ outcome: "partial", peers: [PEER] }), JSON.stringify({ outcome: "partial", peers: [PEER] })]) {
      let lost = false;
      const projected = projectClaudeManagedToolResult("SessionPeers", response, false, () => { lost = true; });
      assert.deepEqual(projected, {
        outcome: "partial",
        peers: [{ hostId: HOST_ID, sessionId: SESSION_ID, harness: "claude", activity: "idle", activeTasks: 0, activeShells: 0, available: true }],
      });
      assert.equal(lost, true, "dropped labels mark the observation incomplete");
      assert.doesNotMatch(JSON.stringify(projected), /Laptop|Reviewer session|\/work\/peer/);
    }
    let failed = false;
    assert.equal(projectClaudeManagedToolResult("SessionSend", { content: [{ type: "text", text: SECRET_MESSAGE }], isError: true }, true, () => { failed = true; }), undefined);
    assert.equal(failed, true);
  });

  it("offers one shared redaction: valid opaque addresses and redacted message text", () => {
    const message = "build 12345 is ready; use C:\\build\\12345; diagnostic password=hunter2-private-value";
    const redactedMessage = "build 12345 is ready; use C:\\build\\12345; diagnostic password=[REDACTED]";
    const input = { ...SEND, message };
    const redacted = { hostId: HOST_ID, sessionId: SESSION_ID, message: redactedMessage };
    assert.deepEqual(redactSessionPeerToolInput(SESSION_SEND_TOOL_NAME, input), redacted);
    assert.deepEqual(redactSessionPeerToolInput(`mcp__${SERVER}__SessionSend`, input), redacted);
    assert.deepEqual(redactSessionPeerToolInput("mcp__foreign__SessionSend", input), {
      hostId: HOST_ID, sessionId: SESSION_ID, message: SESSION_SEND_WITHHELD_MESSAGE,
    }, "a foreign same-named tool keeps the prior fail-closed input policy");
    assert.deepEqual(input, { ...SEND, message }, "the caller's input (the delivered payload) is not mutated");
    // Extra fields and invalid addresses are dropped without discarding useful message text.
    assert.deepEqual(redactSessionPeerToolInput(SESSION_SEND_TOOL_NAME, {
      hostId: `private-conversation ${SECRET_MESSAGE}`, sessionId: SECRET_MESSAGE, message, note: SECRET_MESSAGE,
    }), { message: redactedMessage });
    assert.equal(redactSessionPeerToolInput(SESSION_PEERS_TOOL_NAME, input), input);
    assert.equal(redactSessionPeerToolInput("bash", input), input);
    assert.equal(redactSessionPeerToolInput(SESSION_SEND_TOOL_NAME, undefined), undefined);
  });

  it("bounds redacted SessionSend message text and omits image bytes", () => {
    const secret = "hunter2-private-value";
    const message = `password=${secret} ${"x".repeat(20_100)} data:image/png;base64,AAAA`;
    let lost = false;
    const projected = projectClaudeManagedToolInput("SessionSend", {
      hostId: HOST_ID, sessionId: SESSION_ID, message,
    }, () => { lost = true; });
    const retained = projected?.message;
    if (typeof retained !== "string") assert.fail("the bounded message was not retained");
    assert.ok(retained.length <= MAX_OBSERVED_CONTENT_CHARS);
    assert.match(retained, /password=\[REDACTED\]/);
    assert.match(retained, /\[media bytes omitted\]/);
    assert.match(retained, /truncated/);
    assert.doesNotMatch(retained, /hunter2-private-value|AAAA/);
    assert.equal(lost, true);
  });

  it("omits sensitive-key image bytes before redacting SessionSend input", async () => {
    const message = "build 12345 secret=data:image/png;base64,iVBORw0KGgoAAAANSUhEUg";
    const kept = redactSessionPeerToolInput(SESSION_SEND_TOOL_NAME, { ...SEND, message });
    assert.match(String(kept?.message), /build 12345/);
    assert.doesNotMatch(String(kept?.message), /iVBORw0KGgo/);

    const state = createEvidenceState();
    await recordToolCallEvidence({
      state, cwd: "/nonexistent-peer-fixture", toolName: SESSION_SEND_TOOL_NAME,
      toolInput: { ...SEND, message },
      snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 4096 },
    });
    const detail = state.events[0]?.detail ?? "";
    assert.match(detail, /build 12345/);
    assert.doesNotMatch(detail, /iVBORw0KGgo/);
  });

  it("a failed Claude call with private text in address fields retains only redacted message input", () => {
    const privateHost = `conversation-0001 ${SECRET_MESSAGE}`;
    const privateSession = `row-42/${SECRET_MESSAGE}`;
    let lost = false;
    const projected = projectClaudeManagedToolInput("SessionSend", { hostId: privateHost, sessionId: privateSession, message: SECRET_MESSAGE }, () => { lost = true; });
    assert.deepEqual(projected, { message: SECRET_MESSAGE });
    assert.equal(lost, true);
    const failure = { content: [{ type: "text", text: "SessionSend input is invalid: hostId must be ... Nothing was sent." }], isError: true };
    assert.equal(projectClaudeManagedToolResult("SessionSend", failure, true, () => {}), undefined);
    // The shared projector retains the useful message but no private address.
    const call = projectObservedToolEvidence({ stage: "start", toolName: `mcp__${SERVER}__SessionSend`, adapter: "claude-test", toolInput: projected! });
    assert.match(call.event.detail ?? "", /canary/);
    assert.doesNotMatch(JSON.stringify(call.event), /conversation-0001|row-42/);
    // A listing whose addresses are not opaque addresses keeps none of them.
    let listingLost = false;
    const listing = projectClaudeManagedToolResult("SessionPeers", {
      structuredContent: { outcome: "complete", peers: [{ ...PEER, hostId: privateHost, sessionId: privateSession }] },
    }, false, () => { listingLost = true; });
    assert.equal(listingLost, true);
    assert.doesNotMatch(JSON.stringify(listing), /canary|conversation-0001|row-42/);
  });

  it("Pi evidence retains redacted SessionSend input but never echoes it in results", async () => {
    const state = createEvidenceState();
    for (const [toolInput, result, isError] of [
      [{ ...SEND }, sessionSendResult("accepted"), false],
      [{ hostId: `private ${SECRET_MESSAGE}`, sessionId: SESSION_ID, message: SECRET_MESSAGE, extra: SECRET_MESSAGE },
        { content: [{ type: "text", text: "SessionSend input is invalid: hostId must be ... Nothing was sent." }] }, true],
    ] as const) {
      const delivered = structuredClone(toolInput);
      await recordToolCallEvidence({
        state, cwd: "/nonexistent-peer-fixture", toolName: SESSION_SEND_TOOL_NAME, toolInput: delivered,
        snapshotOptions: { maxFileBytes: 1024, maxSnapshotBytes: 4096 },
      });
      recordToolResultEvidence({ state, toolName: SESSION_SEND_TOOL_NAME, toolInput: delivered, result, isError });
      assert.deepEqual(delivered, toolInput, "the delivered payload itself is untouched");
    }
    assert.equal(state.events.length, 4);
    const rendered = JSON.stringify(state.events);
    assert.match(String(state.events[0]!.detail), /canary/);
    assert.match(String(state.events[0]!.detail), new RegExp(SESSION_ID));
    assert.match(String(state.events[2]!.detail), /canary/);
    assert.doesNotMatch(rendered, /private |extra/);
    for (const event of state.events) {
      const text = `${event.summary}\n${event.detail ?? ""}`;
      if (event.phase === "tool_call") assert.match(event.detail ?? "", /canary/);
      else assert.doesNotMatch(text, /canary|PR 7/);
    }
    assert.deepEqual(state.candidates.size, 0, "a message never names candidate paths");
  });

  it("Pi result evidence keeps only a closed outcome: never the wrapped event's input or a quoted diagnostic", () => {
    const state = createEvidenceState();
    // The wrapped hook shape: the event carries the call input beside the tool result.
    recordToolResultEvidence({
      state, toolName: SESSION_SEND_TOOL_NAME, toolInput: { ...SEND },
      result: { toolName: "SessionSend", input: { ...SEND }, result: sessionSendResult("accepted") },
      isError: false,
    });
    // A Pi tool_result event (content/details at top level) with free text quoting the message.
    recordToolResultEvidence({
      state, toolName: SESSION_SEND_TOOL_NAME, toolInput: { ...SEND },
      result: { toolCallId: "pi-ok", input: { ...SEND }, content: [{ type: "text", text: `ok ${SECRET_MESSAGE}` }], details: { result: "refused" } },
      isError: false,
    });
    // An error whose top-level text quotes the message.
    recordToolResultEvidence({
      state, toolName: SESSION_SEND_TOOL_NAME, toolInput: { ...SEND },
      result: { toolCallId: "pi-err", input: { ...SEND }, content: [{ type: "text", text: `failed: ${SECRET_MESSAGE}` }], isError: true },
      isError: true,
    });
    assert.equal(state.events.length, 3);
    const [accepted, refused, failed] = state.events;
    for (const event of state.events) {
      assert.doesNotMatch(`${event.summary}\n${event.detail ?? ""}`, /canary|PR 7/);
    }
    assert.match(`${accepted!.summary}${accepted!.detail ?? ""}`, /accepted/);
    assert.equal(accepted!.isError, false);
    assert.match(`${refused!.summary}${refused!.detail ?? ""}`, /refused/);
    assert.equal(failed!.isError, true, "the error flag is kept as reported");
    assert.match(`${failed!.summary}${failed!.detail ?? ""}`, /\[peer send diagnostic withheld\]/);
    assert.doesNotMatch(`${failed!.summary}${failed!.detail ?? ""}`, /accepted|refused|unavailable/);
  });

  it("#1192 each completed handoff is one positive sentence without warnings", () => {
    for (const outcome of ["accepted", "claude_inbox_delivered"] as SessionPeerResult[]) {
      const text = textOf(sessionSendResult(outcome));
      assert.equal(text.split(/(?<=\.)\s/).length, 1, `${outcome} is one sentence`);
      assert.doesNotMatch(text, /unknown|resend|retry|duplicate|not that|read|process|act on|reply/i, outcome);
      assert.equal(sessionSendOutcomeFromEvidenceText(text), outcome);
    }
    assert.equal(textOf(sessionSendResult("accepted")), "The peer's host accepted the message for delivery.");
    // Genuine uncertainty keeps its warning and resend guidance.
    assert.match(textOf(sessionSendResult("unknown")), /may or may not have reached the peer/);
  });

  it("#1078 evidence projection recognizes claude_inbox_delivered from its structured result or fixed text", () => {
    const delivered = sessionSendResult("claude_inbox_delivered");
    assert.equal(sessionSendEvidenceOutcome(delivered), "claude_inbox_delivered");
    assert.equal(sessionSendEvidenceOutcome({ result: delivered }), "claude_inbox_delivered");
    // Text-only completion: only the module's own fixed sentence is recognized.
    assert.equal(sessionSendEvidenceOutcome({ content: delivered.content }), "claude_inbox_delivered");
    assert.equal(sessionSendOutcomeFromEvidenceText("The message was delivered to Claude's inbox."), "claude_inbox_delivered");
    assert.equal(sessionSendOutcomeFromEvidenceText("claude_inbox_delivered"), "claude_inbox_delivered");
    assert.equal(sessionSendOutcomeFromEvidenceText("The message was delivered to Claude's inbox. extra"), undefined);
    assert.equal(sessionSendEvidenceOutcome(delivered, true), "[peer send diagnostic withheld]", "an error is withheld");
    const state = createEvidenceState();
    recordToolResultEvidence({ state, toolName: SESSION_SEND_TOOL_NAME, toolInput: { ...SEND }, result: delivered, isError: false });
    assert.equal(state.events.length, 1);
    const rendered = `${state.events[0]!.summary}${state.events[0]!.detail ?? ""}`;
    assert.match(rendered, /claude_inbox_delivered/, "evidence keeps the closed outcome word");
    assert.doesNotMatch(rendered, /canary|PR 7|withheld/);
  });

  it("the shared native projector retains redacted SessionSend input for bare and MCP names", () => {
    for (const toolName of [SESSION_SEND_TOOL_NAME, `mcp__${SERVER}__SessionSend`]) {
      const { event } = projectObservedToolEvidence({ stage: "start", toolName, adapter: "fixture", toolInput: { ...SEND, extra: SECRET_MESSAGE } });
      const detail = event.detail ?? "";
      const rendered = `${event.summary}\n${detail}`;
      assert.equal(JSON.parse(detail).message, SECRET_MESSAGE, toolName);
      assert.doesNotMatch(event.summary, /canary|PR 7/, toolName);
      assert.doesNotMatch(rendered, /peer message body withheld|extra/, toolName);
    }
  });
});
