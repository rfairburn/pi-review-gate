import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";

import type { NativeHookSourceHandlers, NativeMcpRegistration } from "../src/session-host/broker";
import {
  __test as instancesTest,
  InstanceManager,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstancePty,
  type NativeCliLaunchDescriptor,
  type NativeMcpLaneContext,
  type NativeMcpLaneRunScope,
  type NativeStatusObserverContext,
} from "../src/session-host/instances";
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV, selectClaudeInboxAnnouncement, type ClaudeInboxAnnouncementCandidate } from "../src/session-host/native-claude-inbox-announcement";
import {
  setClaudeInboxDarwinProofSeamsForTests,
  setClaudeInboxPlatformForTests,
  type ClaudeInboxEndpointIdentity,
} from "../src/session-host/native-claude-inbox-delivery";
import { NativeClaudeInboxSlot, type ClaudeInboxHost, type ClaudeInboxStart } from "../src/session-host/native-claude-inbox-slot";
import { NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS } from "../src/session-host/native-claude-tool-calls";
import type { NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { OwnedNativeCodexBackendResource } from "../src/session-host/native-launch-codex-backend";
import {
  NATIVE_MCP_CLEAR_MAX_CONVERSATIONS,
  NATIVE_MCP_REVISIT_QUARANTINE_MS,
  NativeMcpLane,
  type NativeMcpLaneCall,
  type NativeMcpLaneHost,
  type NativeMcpLaneOptions,
  type NativeMcpLaneScope,
} from "../src/session-host/native-mcp-lane";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import {
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/**
 * Owner tests for one run's native MCP lane: its transport, scope transitions, call
 * admission, and revocation. The owner cases drive the real lane over a fake row that
 * records every callback in order; the manager cases trace the same order through the
 * real `InstanceManager` with a synthetic PTY. No provider, broker, or relay runs.
 */

const A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const B = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
const C = "3b2a1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d";
const SERVER = `pi_review_gate_${"d4".repeat(16)}`;
const SPACE = "/synthetic/workspace";
const START = 1_000_000;

const hook = (fields: Partial<NativeHookEvent>): NativeHookEvent => ({ backend: "claude", ...fields }) as NativeHookEvent;
const tool = (name: string): string => `mcp__${SERVER}__${name}`;
const NO_SCOPE = /no current proved conversation/u;
const NO_CORRELATION = /without its exact post-clear correlation/u;
const REVOKED_LATE = /revoked before its result was returned/u;

/** What the owned relay of one fake Codex backend publishes now. */
interface CodexFacts {
  live: boolean;
  phase: "named" | "withdrawn" | "reconnecting";
  threadId: string;
  selection: number;
  connectionId: string;
}

/** The fake row and run behind one lane, with every callback and abort recorded in order. */
class Row {
  readonly log: string[] = [];
  readonly calls: NativeMcpLaneCall[] = [];
  readonly facts = new Map<OwnedNativeCodexBackendResource, CodexFacts>();
  readonly lane: NativeMcpLane;
  fences = true;
  live = false;
  confirmed = false;
  conversationId: string | undefined;
  resumeTarget: string | undefined;
  backend: OwnedNativeCodexBackendResource | undefined;
  version: string | undefined = "2.1.330";
  attached = false;
  connection: object | undefined = { relay: 1 };
  now = START;
  /** Whether the observer acts on the hooks it is handed. */
  observes = true;
  /** Runs inside each hook's dispatch, before the observer acts on it. */
  duringDispatch: () => void = () => undefined;
  onScopeEnded: (scope: NativeMcpLaneScope) => void = () => undefined;
  onSettled: () => void = () => undefined;

  constructor(options: Partial<NativeMcpLaneOptions> = {}) {
    const host: NativeMcpLaneHost = {
      runOwned: () => true,
      runFencesHold: () => this.fences,
      identity: () => ({
        conversationId: this.conversationId, live: this.live, confirmed: this.confirmed, resumeTarget: this.resumeTarget,
      }),
      retainedBackend: () => this.backend,
      claudeVersion: () => this.version,
      route: () => undefined,
      attachedRecoveryProved: () => this.attached,
      providerChanging: () => { this.log.push("provider changing"); },
      peerAddressCleared: (id) => { this.log.push(`address cleared ${id}`); },
      scopeEnded: (scope) => {
        this.log.push(`scope ended ${scope.conversationId}`);
        this.onScopeEnded(scope);
      },
      runScopeOpened: (runScope) => {
        this.log.push("run scope opened");
        runScope.signal.addEventListener("abort", () => this.log.push("run scope aborted"));
      },
      callOpened: (call) => {
        this.calls.push(call);
        return () => {
          this.log.push("call settled");
          this.onSettled();
        };
      },
      promote: () => assert.fail("no continuation is promoted here"),
      routeSaved: () => assert.fail("no route is saved here"),
    };
    const read = (resource: OwnedNativeCodexBackendResource): CodexFacts => this.facts.get(resource)!;
    this.lane = new NativeMcpLane({
      rowId: "row", backend: "claude", workspace: SPACE, host, now: () => this.now, serverName: () => SERVER,
      codex: {
        live: (resource) => read(resource).live,
        withdrawn: (resource) => read(resource).phase === "withdrawn",
        reconnecting: (resource) => read(resource).phase === "reconnecting",
        selection: (resource) => {
          const { phase, threadId, selection, connectionId } = read(resource);
          return phase === "named" ? { threadId, selection, connectionId } : undefined;
        },
      },
      ...options,
    });
    this.lane.signal.addEventListener("abort", () => this.log.push("lane aborted"));
    const registration: Partial<NativeMcpRegistration> = {
      release: () => { this.log.push("registration released"); },
      liveConnection: () => this.connection,
    };
    this.lane.adopt(registration as NativeMcpRegistration);
  }

  /** The row's identity channel: `live` moves before the lane hears of it, the id after. */
  accept(conversationId: string): void {
    this.confirmed = true;
    this.live = true;
    this.lane.conversationAccepted(conversationId);
    this.conversationId = conversationId;
  }

  lose(): void {
    this.live = false;
    this.lane.conversationLost();
    this.conversationId = undefined;
  }

  /** One authenticated hook, in the manager's order, with an observer that behaves as Claude's does. */
  deliver(fields: Partial<NativeHookEvent>): "stale" | "delivered" {
    const event = hook(fields);
    this.lane.reservePreProof(event);
    if (this.lane.isStaleRevisitEnd(event)) return "stale";
    const pass = this.lane.beginHook(event);
    try {
      this.duringDispatch();
      if (this.observes && event.agent_id === undefined) {
        if (event.hook_event_name === "SessionStart") this.accept(event.session_id!);
        if (event.hook_event_name === "SessionEnd" && this.live && event.session_id === this.conversationId
          && (event.reason === "clear" || event.reason === "resume")) this.lose();
        if (event.hook_event_name === "PreToolUse") {
          this.lane.rootToolAccepted(event.session_id!, event.tool_use_id!, event.tool_name!);
        }
      }
    } finally {
      this.lane.endHook(pass);
    }
    this.lane.hookObserved(event, pass);
    return "delivered";
  }

  start(session: string, source: "startup" | "clear" | "resume", fields: Partial<NativeHookEvent> = {}): void {
    this.deliver({ hook_event_name: "SessionStart", session_id: session, source, cwd: SPACE, ...fields });
  }

  end(session: string, reason: string, fields: Partial<NativeHookEvent> = {}): "stale" | "delivered" {
    return this.deliver({ hook_event_name: "SessionEnd", session_id: session, reason, ...fields } as Partial<NativeHookEvent>);
  }

  pre(session: string, toolUseId: string, name = "Echo", fields: Partial<NativeHookEvent> = {}): void {
    this.deliver({ hook_event_name: "PreToolUse", session_id: session, tool_use_id: toolUseId, tool_name: tool(name), ...fields });
  }

  call(toolUseId: string, name = "Echo", threadId?: string): Promise<string> {
    return this.lane.dispatch(undefined, { name, toolUseId, threadId }, async (context) => context.conversationId);
  }

  takeLog(): string[] { return this.log.splice(0); }

  codex(facts: Partial<CodexFacts> = {}): CodexFacts {
    const resource = {} as OwnedNativeCodexBackendResource;
    const full: CodexFacts = { live: true, phase: "named", threadId: A, selection: 0, connectionId: "relay-1", ...facts };
    this.facts.set(resource, full);
    this.backend = resource;
    return full;
  }
}

const claudeRow = (): Row => {
  const row = new Row();
  row.start(A, "startup");
  row.takeLog();
  return row;
};

const codexRow = (codexContinuity = true): { row: Row; facts: CodexFacts } => {
  const row = new Row({ backend: "codex", codexContinuity });
  const facts = row.codex();
  row.accept(A);
  row.takeLog();
  return { row, facts };
};

/* ------------------------------------------------------------- revocation */

test("lane revocation: the exact order, once, with an ended scope still readable inside it", async () => {
  const row = claudeRow();
  await row.call("T1");
  const scope = row.lane.currentScope()!;
  row.takeLog();
  row.lane.holdStartupCatalog(() => {
    row.log.push("catalog withdrawn");
    assert.equal(row.lane.revoked, true, "the fence falls before anything is withdrawn");
    assert.equal(scope.ended, false);
  });
  row.onScopeEnded = (ended) => {
    assert.equal(ended, scope, "a scope is reported by its own identity");
    assert.equal(ended.ended, true);
    assert.equal(ended.runScope?.signal.aborted, false, "calls are aborted only after the row heard");
    assert.equal(row.lane.currentScope(), undefined);
    assert.equal(row.lane.retainedScope(), scope);
    assert.equal(row.lane.unfencedOpenScope(), undefined);
    assert.equal(row.lane.loss(), "lane-revoked");
    row.lane.revoke();
  };
  row.lane.revoke();
  const once = ["catalog withdrawn", `scope ended ${A}`, "run scope aborted", "registration released", "lane aborted"];
  assert.deepEqual(row.takeLog(), once);
  row.lane.revoke();
  row.lane.hookFailed();
  row.start(B, "clear");
  assert.deepEqual(row.takeLog(), [], "revocation is terminal and never repeats");
  assert.equal(row.lane.retainedScope(), scope, "no later start opens another scope");

  let withdrawn = 0;
  row.lane.holdStartupCatalog(() => { withdrawn += 1; });
  assert.equal(withdrawn, 1, "a revoked lane never holds a catalog");
  assert.equal(row.lane.connected(), false);
  await assert.rejects(row.call("T2"), NO_SCOPE);
});

test("lane revocation: a registration that refuses release still leaves the lane aborted", () => {
  const row = claudeRow();
  const refusing: Partial<NativeMcpRegistration> = { release: () => { throw new Error("synthetic"); } };
  row.lane.adopt(refusing as NativeMcpRegistration);
  row.lane.revoke();
  assert.deepEqual(row.takeLog(), [`scope ended ${A}`, "lane aborted"]);
});

test("lane fences: a fallen run fence refuses at once and revokes nothing", async () => {
  const row = claudeRow();
  row.fences = false;
  assert.equal(row.lane.currentScope(), undefined);
  await assert.rejects(row.call("T1"), NO_SCOPE);
  assert.deepEqual([row.lane.revoked, row.lane.signal.aborted, row.takeLog().length], [false, false, 0]);
  row.fences = true;
  assert.equal(await row.call("T2"), A, "every fence is read at call time");
});

/* ------------------------------------------------------ Claude replacement */

test("lane replacement: a proved clear ends one scope and opens the next on the same transport", async () => {
  const row = claudeRow();
  let finish: () => void = () => undefined;
  const inFlight = row.lane.dispatch(undefined, { name: "Echo", toolUseId: "X" }, () =>
    new Promise<string>((resolve) => { finish = () => resolve("late"); }));
  const first = row.lane.currentScope()!;
  row.takeLog();

  row.end(A, "clear");
  assert.deepEqual(row.takeLog(), [`scope ended ${A}`, "run scope aborted"]);
  assert.equal(row.calls[0]!.context.signal.aborted, true);
  assert.equal(row.lane.loss(), "clear-pending");
  await assert.rejects(row.call("gap"), NO_SCOPE);
  row.deliver({ hook_event_name: "PostToolUse", session_id: A, tool_use_id: "X", tool_name: tool("Echo") });
  assert.equal(row.lane.revoked, false, "a late tool hook of the ended conversation only waits");

  row.start(B, "clear");
  finish();
  await assert.rejects(inFlight, REVOKED_LATE);
  const second = row.lane.currentScope()!;
  assert.notEqual(second, first);
  assert.deepEqual([second.conversationId, second.correlated, first.correlated], [B, true, false]);
  await assert.rejects(row.call("unseen"), NO_CORRELATION);
  await assert.rejects(row.lane.dispatch(undefined, undefined, async () => "list"), NO_CORRELATION, "discovery never reaches the delegate");
  row.pre(B, "T1");
  assert.equal(await row.call("T1"), B);
  await assert.rejects(row.call("T1"), NO_CORRELATION, "one correlation admits one call");
  assert.notEqual(second.runScope, first.runScope);
  assert.equal(row.calls.at(-1)!.rootProved, true);
  assert.equal(row.log.includes("registration released"), false);
  row.connection = { relay: 2 };
  assert.equal(row.lane.currentScope(), undefined, "the scope is pinned to the connection that spanned the clear");
  assert.equal(row.lane.loss(), "connection-changed");
});

test("lane replacement: a start-only successor is accepted only by its own dispatch", () => {
  const accepted = claudeRow();
  accepted.start(B, "resume");
  assert.deepEqual([accepted.lane.currentScope()?.conversationId, accepted.lane.currentScope()?.correlated], [B, true]);
  assert.deepEqual(accepted.takeLog(), [`scope ended ${A}`]);

  const silent = claudeRow();
  silent.observes = false;
  silent.start(B, "resume");
  assert.deepEqual(silent.takeLog(), [`scope ended ${A}`, "registration released", "lane aborted"]);
});

test("lane replacement: every unproved transition revokes", () => {
  const cleared = (row: Row): void => { row.end(A, "clear"); assert.equal(row.lane.loss(), "clear-pending"); };
  const cases: readonly (readonly [string, (row: Row) => void])[] = [
    ["another connection", (row) => { cleared(row); row.connection = {}; row.start(B, "clear"); }],
    ["another source", (row) => { cleared(row); row.start(B, "resume"); }],
    ["another workspace", (row) => { cleared(row); row.start(B, "clear", { cwd: "/elsewhere" }); }],
    ["the ended conversation itself", (row) => { cleared(row); row.start(A, "clear"); }],
    ["a second root end", (row) => { cleared(row); row.end(A, "logout"); }],
    ["a foreign conversation's hook", (row) => { cleared(row); row.pre(C, "T1"); }],
    ["a lost delivery", (row) => { cleared(row); row.lane.hookFailed(); }],
    ["an identity outside the start", (row) => { cleared(row); row.accept(B); }],
    ["a second identity loss", (row) => { cleared(row); row.lane.conversationLost(); }],
    ["a successor the observer ignored", (row) => { cleared(row); row.observes = false; row.start(B, "clear"); }],
    ["an end the observer ignored", (row) => { row.observes = false; row.end(A, "clear"); }],
    ["a connection replaced during the start", (row) => {
      cleared(row);
      row.duringDispatch = () => { row.connection = {}; };
      row.start(B, "clear");
    }],
    ["fallen run fences", (row) => { cleared(row); row.fences = false; row.start(B, "clear"); }],
    ["an old CLI", (row) => { row.version = "2.1.329"; row.end(A, "clear"); }],
    ["no verified CLI", (row) => { row.version = undefined; row.end(A, "clear"); }],
    ["no live connection", (row) => { row.connection = undefined; row.end(A, "clear"); }],
    ["an ordinary end", (row) => { row.end(A, "logout"); }],
    ["an ordinary identity change", (row) => { row.accept(B); }],
    ["an ordinary identity loss", (row) => { row.lose(); }],
  ];
  for (const [what, act] of cases) {
    const row = claudeRow();
    act(row);
    assert.equal(row.lane.revoked, true, what);
    assert.equal(row.log.filter((entry) => entry === "registration released").length, 1, what);
  }
});

test("lane replacement: hooks that are not the bound root's own change nothing", () => {
  const row = claudeRow();
  const scope = row.lane.currentScope();
  row.end(A, "clear", { agent_id: "child" });
  row.end(B, "clear");
  row.lane.hookFailed();
  row.accept(A);
  assert.equal(row.lane.currentScope(), scope);
  assert.deepEqual(row.takeLog(), []);
});

test("lane first bind: only this launch's own resume may start an unbound lane with a resume", () => {
  const launch = new Row();
  launch.resumeTarget = A;
  launch.start(A, "resume");
  assert.deepEqual([launch.lane.currentScope()?.conversationId, launch.lane.currentScope()?.correlated], [A, true],
    "a restore cannot prove the launch boundary, so its calls need correlation");
  for (const [what, act] of [
    ["another resume", (row: Row) => { row.start(B, "resume"); }],
    ["a resume after another proof", (row: Row) => { row.confirmed = true; row.start(A, "resume"); }],
    ["a clear start", (row: Row) => { row.start(A, "clear"); }],
    ["a clear end", (row: Row) => { row.end(A, "clear"); }],
  ] as const) {
    const row = new Row();
    row.resumeTarget = A;
    act(row);
    assert.deepEqual([row.lane.revoked, row.lane.retainedScope()], [true, undefined], what);
  }
});

test("lane revisit: a late end of the earlier visit is stale, and old relays cannot correlate", async () => {
  const row = claudeRow();
  row.start(B, "resume");
  row.now += 1_000;
  const endedAt = row.now;
  row.end(B, "resume", { relayStartedAtMs: row.now });
  row.now += 10;
  const revisit = row.now;
  row.start(A, "resume", { relayStartedAtMs: revisit });
  const scope = row.lane.currentScope()!;
  assert.equal(scope.conversationId, A);
  row.takeLog();

  assert.equal(row.end(A, "clear", { relayStartedAtMs: revisit - 1 }), "stale");
  assert.equal(row.end(A, "logout", { relayStartedAtMs: undefined, agent_id: "child" }), "delivered");
  assert.equal(row.lane.currentScope(), scope);

  const open = START + NATIVE_MCP_REVISIT_QUARANTINE_MS;
  assert.ok(open > endedAt, "the window runs from that conversation's own earlier end");
  row.now = open + 5;
  row.pre(A, "early", "Echo", { relayStartedAtMs: open - 1 });
  await assert.rejects(row.call("early"), NO_CORRELATION);
  row.pre(A, "early", "Echo", { relayStartedAtMs: open + 1 });
  await assert.rejects(row.call("early"), NO_CORRELATION, "a key spent in quarantine stays spent");
  row.pre(A, "fresh", "Echo", { relayStartedAtMs: open });
  assert.equal(await row.call("fresh"), A);

  assert.equal(row.end(A, "clear", { relayStartedAtMs: row.now }), "delivered");
  assert.equal(row.end(A, "clear", { relayStartedAtMs: revisit - 1 }), "stale", "nor may it cancel the pending successor");
  row.start(C, "clear");
  assert.equal(row.lane.currentScope()?.conversationId, C);
});

test("lane history: a full conversation history is never forgotten to recover one more", () => {
  const row = claudeRow();
  let current = A;
  for (let served = 1; served < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS; served += 1) {
    const next = randomUUID();
    row.end(current, "clear");
    row.start(next, "clear");
    current = next;
  }
  assert.equal(row.lane.currentScope()?.conversationId, current);
  row.end(current, "clear");
  assert.equal(row.lane.revoked, true);

  const reused = claudeRow();
  reused.start(B, "resume");
  reused.end(B, "clear");
  reused.start(A, "clear");
  assert.equal(reused.lane.revoked, true, "a clear never reopens a served conversation");
});

test("lane history: a key store filled by a scope's own end revokes inside that end, once", async () => {
  const row = claudeRow();
  for (let spent = 1; spent < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS; spent += 1) await row.call(`K${spent}`);
  row.start(B, "resume");
  assert.equal(row.lane.currentScope()?.conversationId, B);
  row.pre(B, "last");
  row.takeLog();
  row.end(B, "clear");
  assert.deepEqual(row.takeLog(), [`scope ended ${B}`, "registration released", "lane aborted"]);
  row.start(C, "clear");
  assert.deepEqual([row.lane.loss(), row.lane.currentScope()], ["lane-revoked", undefined]);
});

/* --------------------------------------------------------- call admission */

test("lane dispatch: invoke runs in the caller's turn, and settling precedes the last currency check", async () => {
  const row = claudeRow();
  let invoked: NativeMcpLaneContext | undefined;
  const answer = row.lane.dispatch(undefined, { name: "Echo", toolUseId: "T1" }, async (context) => {
    invoked = context;
    assert.equal(row.calls[0]?.context, context, "the host holds the exact context before the delegate runs");
    return "ok";
  });
  assert.ok(invoked, "no await stands between admission and the delegate");
  assert.equal(Object.isFrozen(invoked), true);
  assert.deepEqual([invoked.rowId, invoked.backend, invoked.workspace, invoked.conversationId], ["row", "claude", SPACE, A]);
  assert.equal(await answer, "ok");
  assert.deepEqual(row.takeLog(), ["run scope opened", "call settled"]);

  row.onSettled = () => { row.fences = false; };
  await assert.rejects(row.call("T2"), REVOKED_LATE, "a fence that falls while settling still discards the result");
  row.fences = true;
  row.onSettled = () => undefined;
  await assert.rejects(row.lane.dispatch(undefined, { name: "Echo", toolUseId: "T3" }, async () => { throw new Error("delegate failed"); }), /delegate failed/u);
  assert.deepEqual(row.takeLog(), ["call settled", "call settled"], "a failed call settles too, and the run scope opens once");
});

test("lane dispatch: one request's cancellation ends that call only", async () => {
  const row = claudeRow();
  const request = new AbortController();
  let context: NativeMcpLaneContext | undefined;
  const pending = row.lane.dispatch(request.signal, { name: "Echo", toolUseId: "T1" }, async (next) => {
    context = next;
    request.abort();
  });
  await assert.rejects(pending, REVOKED_LATE);
  const run = context!.run!;
  assert.deepEqual([context!.signal.aborted, context!.isCurrent(), run.signal.aborted, run.isCurrent()], [true, false, false, true]);
  await row.call("T2");
  assert.equal(row.calls[1]!.context.run, run, "every call of a scope shares its one run object");
});

test("lane dispatch: a first-scope peer call needs the accepted root hook; others carry no root proof", async () => {
  const row = claudeRow();
  await assert.rejects(row.call("P0", "SessionSend"), /peer call without its exact root PreToolUse/u);
  row.observes = false;
  row.pre(A, "P1", "SessionSend");
  await assert.rejects(row.call("P1", "SessionSend"), /peer call/u, "a hook the observer did not admit proves nothing");
  row.observes = true;
  row.pre(A, "P2", "SessionSend");
  await assert.rejects(row.call("P2", "SessionPeers"), /peer call/u, "the key names one exact tool");
  row.pre(A, "P3", "SessionSend");
  await row.call("P3", "SessionSend");
  await row.call("T1");
  await row.lane.dispatch(undefined, undefined, async () => "list");
  assert.deepEqual(row.calls.map((call) => call.rootProved), [true, false, false]);

  row.pre(A, "P4", "SessionSend");
  row.lane.bindPeerTranscript(A, () => "k1");
  row.lane.transcriptRebound(B);
  assert.deepEqual(row.lane.currentScope()?.peerTranscript, { key: "k1" });
  row.lane.transcriptRebound(A);
  assert.equal(row.lane.currentScope()?.peerTranscript, null, "peer delivery is suspended until a start proves it");
  await assert.rejects(row.call("P4", "SessionSend"), /peer call/u, "a rebound spends what was armed before it");
});

test("lane peer transcript: the key is asked only for the open scope's session, and an equal key keeps the object", () => {
  const row = claudeRow();
  row.lane.bindPeerTranscript(B, () => assert.fail("another session's key is never derived"));
  row.lane.bindPeerTranscript(A, () => "k1");
  const bound = row.lane.currentScope()!.peerTranscript;
  row.lane.bindPeerTranscript(A, () => "k1");
  assert.equal(row.lane.currentScope()!.peerTranscript, bound);
  row.lane.transcriptRebound(A);
  row.lane.bindPeerTranscript(A, () => "k1");
  assert.notEqual(row.lane.currentScope()!.peerTranscript, bound, "a return to the same transcript is a new proof");
  row.lane.revoke();
  row.lane.bindPeerTranscript(A, () => assert.fail("an ended scope binds nothing"));
});

test("lane recovery: only a proved, connected Claude attachment resumes without a correlation", async () => {
  const row = new Row();
  row.resumeTarget = A;
  row.start(A, "resume");
  const recover = (): Promise<string> => row.lane.recoverAttached(row.lane.signal, async (context) => context.conversationId);
  await assert.rejects(recover(), /no verified Claude attachment/u);
  row.attached = true;
  const { connection } = row;
  row.connection = undefined;
  await assert.rejects(recover(), /no verified Claude attachment/u);
  row.connection = connection;
  assert.equal(await recover(), A);
  assert.equal(row.calls[0]!.rootProved, false);
});

/* --------------------------------------------------------- Claude continuity */

test("lane continuity: losses and replacements keep the transport, and the host hears them in order", async () => {
  const row = new Row({ claudeContinuity: { platform: "linux" } });
  row.accept(A);
  assert.deepEqual(row.takeLog(), ["provider changing"]);
  const first = row.lane.currentScope()!;
  assert.deepEqual([first.conversationId, first.correlated, row.lane.servesFixedCatalog()], [A, true, true]);
  row.live = false;
  row.lane.conversationLost();
  assert.deepEqual([row.lane.currentScope(), row.lane.ownerScopeCurrent(first), row.lane.revoked], [undefined, true, false],
    "an observation gap refuses new calls but keeps the owner");
  row.accept(A);
  assert.equal(row.lane.currentScope(), first);
  assert.deepEqual(row.takeLog(), []);

  row.onScopeEnded = () => assert.equal(row.lane.claude?.providerId, A, "the host still sees the old provider while its scope ends");
  row.accept(B);
  assert.deepEqual(row.takeLog(), ["provider changing", `scope ended ${A}`]);
  row.onScopeEnded = () => undefined;
  assert.equal(row.lane.claude?.screen(hook({ hook_event_name: "SessionEnd", session_id: B, reason: "clear" })), "admit");
  assert.deepEqual(row.takeLog(), [`address cleared ${B}`, `scope ended ${B}`]);
  assert.equal(row.lane.isStaleRevisitEnd(hook({ hook_event_name: "SessionEnd", session_id: B, reason: "clear" })), false);
  row.lane.endHook(row.lane.beginHook(hook({ hook_event_name: "SessionStart", session_id: C, source: "clear", cwd: SPACE })));
  assert.equal(row.lane.revoked, false, "its own owner decides replacements, never the clear recovery");
});

/* ------------------------------------------------------------ owned Codex */

test("lane Codex: an in-session successor needs a strictly newer selection, and its own identity", async () => {
  const { row, facts } = codexRow();
  const first = row.lane.currentScope()!;
  assert.deepEqual([first.codexSelection, first.codexInitialConnection, first.correlated], [0, "relay-1", false]);
  assert.equal(await row.call("ignored", "Echo", A), A);
  for (const thread of [undefined, B]) await assert.rejects(row.call("T", "Echo", thread), /does not name its bound root thread/u);
  assert.deepEqual([row.lane.servesFixedCatalog(), row.lane.rootFreeWindow()], [false, false]);
  row.takeLog();

  Object.assign(facts, { threadId: B, selection: 1 });
  row.lose();
  assert.deepEqual(row.takeLog(), [`scope ended ${A}`, "run scope aborted"]);
  assert.deepEqual([row.lane.servesFixedCatalog(), row.lane.rootFreeWindow(), row.lane.loss()], [true, true, "successor-root"]);
  await assert.rejects(row.call("T", "Echo", B), NO_SCOPE);
  row.accept(B);
  assert.deepEqual([row.lane.currentScope()?.conversationId, row.lane.currentScope()?.codexSelection], [B, 1]);
  assert.deepEqual([row.lane.servesFixedCatalog(), row.lane.loss()], [false, undefined]);
  Object.assign(facts, { threadId: A, selection: 2 });
  row.lose();
  row.accept(A);
  assert.equal(row.lane.currentScope()?.conversationId, A, "a served root may come back under a newer selection");

  for (const [what, act] of [
    ["the same selection", (next: Row) => { next.lose(); }],
    ["another thread", (next: Row, seen: CodexFacts) => { seen.selection = 1; next.lose(); next.accept(B); }],
    ["no newer selection any more", (next: Row, seen: CodexFacts) => {
      Object.assign(seen, { threadId: B, selection: 1 });
      next.lose();
      seen.selection = 0;
      next.accept(B);
    }],
    ["a second loss", (next: Row, seen: CodexFacts) => { seen.selection = 1; next.lose(); next.lane.conversationLost(); }],
  ] as const) {
    const next = codexRow();
    act(next.row, next.facts);
    assert.equal(next.row.lane.revoked, true, what);
  }
});

test("lane Codex: the lane is pinned to the exact backend it bound on", () => {
  for (const unusable of [{ live: false }, { phase: "withdrawn" }] as const) {
    const row = new Row({ backend: "codex" });
    row.codex(unusable);
    row.accept(A);
    assert.deepEqual([row.lane.revoked, row.lane.ownedBackend], [true, undefined]);
  }
  const { row, facts } = codexRow();
  const bound = row.backend!;
  row.codex();
  const other = row.backend!;
  assert.equal(row.lane.loss(), "backend-not-live", "the row retains another backend");
  row.lane.revokeIfRootWithdrawn();
  row.lane.backendSettled(other);
  assert.equal(row.lane.revoked, false);
  row.backend = bound;
  facts.phase = "withdrawn";
  assert.equal(row.lane.loss(), "root-withdrawn");
  row.lane.revokeIfRootWithdrawn();
  assert.equal(row.lane.revoked, true);

  const settled = codexRow().row;
  settled.lane.backendSettled(settled.backend!);
  assert.deepEqual(settled.takeLog(), [`scope ended ${A}`, "registration released", "lane aborted"]);
  const unbound = new Row({ backend: "codex" });
  unbound.codex();
  unbound.lane.backendSettled(unbound.backend!);
  assert.equal(unbound.lane.revoked, true, "a lane that never bound ends with its launch's backend");
  const claude = claudeRow();
  claude.lane.backendSettled(other);
  assert.equal(claude.lane.revoked, false);
});

test("lane Codex: a reconnect keeps a continuity owner but not the call it interrupted", async () => {
  const { row, facts } = codexRow();
  const scope = row.lane.currentScope()!;
  let context: NativeMcpLaneContext | undefined;
  const pending = row.lane.dispatch(undefined, { name: "Echo", toolUseId: undefined, threadId: A }, async (next) => {
    context = next;
    facts.phase = "reconnecting";
  });
  await assert.rejects(pending, REVOKED_LATE);
  assert.deepEqual([row.lane.currentScope(), row.lane.ownerScopeCurrent(scope), row.lane.servesFixedCatalog()], [undefined, true, true]);
  Object.assign(facts, { phase: "named", connectionId: "relay-2" });
  assert.equal(row.lane.currentScope(), scope);
  assert.deepEqual([context!.isCurrent(), context!.run!.isCurrent()], [false, true], "only the new connection's calls are current");
  assert.equal(await row.call("T", "Echo", A), A);
});

test("lane loss: the label names the first failing fact, in order", () => {
  const { row } = codexRow(false);
  assert.equal(row.lane.loss(), undefined);
  row.conversationId = B;
  assert.equal(row.lane.loss(), "conversation-changed");
  row.live = false;
  assert.equal(row.lane.loss(), "conversation-not-live");
  row.fences = false;
  assert.equal(row.lane.loss(), "run-not-current");
  row.lane.revoke();
  assert.equal(row.lane.loss(), "lane-revoked");
  const fresh = new Row();
  assert.deepEqual([fresh.lane.loss(), fresh.lane.servesFixedCatalog(), fresh.lane.rootFreeWindow()], ["unbound", true, true]);
  fresh.fences = false;
  assert.equal(fresh.lane.servesFixedCatalog(), true, "pre-proof discovery works before the run is activated");
});

/* --------------------------------------------------------- through the manager */

interface HostedLane {
  readonly manager: InstanceManager;
  readonly id: string;
  readonly trace: string[];
  readonly run: NativeMcpLaneRunScope;
  readonly send: (fields: Partial<NativeHookEvent>) => void;
  readonly call: (toolUseId: string) => Promise<unknown>;
  readonly announce: (session: string) => void;
  readonly exit: () => void;
}

/** One bound Claude row with a degraded callback card and an open run scope, tracing every teardown edge. */
async function withHostedLane(body: (hosted: HostedLane) => Promise<void>): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "bnd-mcp-")));
  const packageRoot = join(root, "package");
  const home = join(root, "home");
  const space = join(root, "workspace");
  for (const dir of [join(packageRoot, "dist", "src", "session-host"), home, space, join(root, "agent")]) mkdirSync(dir, { recursive: true });
  for (const file of ["index.js", "session-host/reporter.js", "session-host/bootstrap-preload.js"]) {
    writeFileSync(join(packageRoot, "dist", "src", file), "// Synthetic fixture; never executed.\n");
  }
  const piExecutable = join(root, "mock-pi");
  writeFileSync(piExecutable, "#!/usr/bin/env node\n");
  chmodSync(piExecutable, 0o755);

  const trace: string[] = [];
  const contexts: NativeMcpLaneContext[] = [];
  const exits: ((event: { exitCode: number }) => void)[] = [];
  let endpoint: NativeMcpToolEndpoint | undefined;
  let handlers: NativeHookSourceHandlers | undefined;
  let manager: InstanceManager | undefined;
  let carded = false;
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    for (const listener of exits) listener({ exitCode: 0 });
  };
  const bootstrap = (instanceId: string) => ({
    version: 1 as const, socketPath: `/synthetic/${instanceId}.sock`, generation: randomUUID(), instanceId, token: randomBytes(32).toString("hex"),
  });
  const quiet = { dispose: () => undefined };
  const pty: InstancePty = {
    pid: 970_101, cols: 80, rows: 24, onData: () => quiet,
    onExit: (listener) => { exits.push(listener); return quiet; },
    on: () => undefined, removeListener: () => undefined, write: () => undefined, resize: () => undefined,
    pause: () => undefined, resume: () => undefined,
    kill: () => { if (!exited) trace.push("child signalled"); exit(); },
  };
  const options: InstanceManagerOptions = {
    packageRoot, piExecutable, args: [], ptyFactory: () => pty,
    statusRegistrar: { register: (instanceId) => ({ bootstrap: bootstrap(instanceId), release: () => undefined }) },
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: join(root, "agent") },
    onChange: (instanceId) => {
      const shown = manager?.list().find((row) => row.id === instanceId)?.callbackDelivery !== undefined;
      if (carded && !shown) trace.push("card cleared");
      carded = shown;
    },
    nativeCliLaunch: (backend, request) => ({
      file: "/synthetic/bin/claude", args: [], env: { PATH: "/synthetic/bin", HOME: home }, cwd: request.workspace,
      claudeInboxCompatibility: { compatibility: "verified", version: "2.1.330" },
      nativeMcp: {
        mcp: "prepared", backend, route: "claude-mcp-config-file", placement: "claude-tui", serverName: SERVER, args: [],
        lease: { root: "/synthetic/mcp", cleanup: async () => { trace.push("files released"); return { removed: true }; } },
      },
    }) as unknown as NativeCliLaunchDescriptor,
    nativeClaudeInbox: true,
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend, next) => {
        handlers = next;
        return { bootstrap: { ...bootstrap(instanceId), backend }, release: () => { trace.push("hooks released"); } };
      },
    },
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => ({
      acceptHook: (event: NativeHookEvent) => {
        if (event.hook_event_name === "SessionStart") context.emitConversationIdentity?.(event.session_id!);
        if (event.hook_event_name === "SessionEnd" && event.reason === "clear") context.emitConversationIdentity?.(null);
        if (event.hook_event_name === "PreToolUse") context.emitRootToolRequest?.(event.session_id!, event.tool_use_id!, event.tool_name!);
      },
      acceptFailure: () => undefined,
      dispose: () => { trace.push("observer disposed"); },
    }),
    nativeMcpLane: {
      serverName: SERVER,
      registrar: {
        registerNativeMcpSource: (instanceId, backend, next) => {
          endpoint = next;
          const connection = {};
          return {
            bootstrap: { ...bootstrap(instanceId), type: "native_mcp_bootstrap", backend },
            release: () => { trace.push("mcp released"); }, liveConnection: () => connection,
          };
        },
      },
      delegate: {
        listTools: async () => [],
        callTool: async (context) => {
          contexts.push(context);
          return { content: [{ type: "text", text: context.conversationId }] };
        },
      },
    },
  };
  manager = new InstanceManager(options);
  try {
    const id = await manager.create({ workspace: space, backend: "claude" } as CreateInstanceOptions);
    const send = (fields: Partial<NativeHookEvent>): void => {
      assert.ok(handlers);
      handlers.onEvent(hook({ cwd: space, ...fields }));
    };
    const call = async (toolUseId: string): Promise<unknown> => {
      assert.ok(endpoint);
      return endpoint.callTool({ name: "Echo", arguments: {}, toolUseId, signal: new AbortController().signal });
    };
    send({ hook_event_name: "SessionStart", session_id: A, source: "startup" });
    await call("T0");
    const run = contexts[0]!.run!;
    run.signal.addEventListener("abort", () => trace.push("run aborted"));
    manager.setNativeCallbackDelivery(id, { state: "degraded", undelivered: 1 });
    assert.equal(carded, true);
    const announce = (session: string): void => {
      assert.ok(handlers?.onClaudeInboxAnnouncement);
      handlers.onClaudeInboxAnnouncement(announcement(session, DARWIN_SOCKET));
    };
    await body({ manager, id, trace, run, send, call, announce, exit });
  } finally {
    exit();
    await disposeInstanceManager(manager);
    rmSync(root, { recursive: true, force: true });
  }
}

const LANE_END = ["card cleared", "run aborted", "mcp released"];

test("manager lane: a proved clear clears the row's card once, and a stop then ends the successor before the child", async () => {
  await withHostedLane(async ({ manager, id, trace, run, send, call, exit }) => {
    send({ hook_event_name: "SessionEnd", session_id: A, reason: "clear" });
    assert.deepEqual(trace.splice(0), ["card cleared", "run aborted"]);
    send({ hook_event_name: "SessionStart", session_id: B, source: "clear" });
    await assert.rejects(call("unseen"));
    send({ hook_event_name: "PreToolUse", session_id: B, tool_use_id: "T1", tool_name: tool("Echo") });
    assert.deepEqual(await call("T1"), { content: [{ type: "text", text: B }] });
    assert.equal(run.isCurrent(), false);
    assert.equal(trace.length, 0);

    manager.setNativeCallbackDelivery(id, { state: "degraded", undelivered: 2 });
    const stopping = manager.stop(id, { confirmed: true });
    assert.deepEqual(trace.slice(0, 4), ["card cleared", "mcp released", "hooks released", "observer disposed"],
      "all of the run's authority is gone in the stop's own turn, before any signal to the child");
    await assert.rejects(call("T2"));
    exit(); // No host needs to signal this child; a Windows stop would only wait for it.
    assert.equal((await stopping).status, "exited");
    assert.equal(trace.filter((entry) => entry === "mcp released").length, 1);
  });
});

test("manager lane: an exit ends the lane before the run's files go, and removal repeats nothing", async () => {
  await withHostedLane(async ({ manager, id, trace, run, call, exit }) => {
    exit();
    assert.deepEqual(trace.slice(0, 5), [...LANE_END, "hooks released", "observer disposed"]);
    assert.ok(trace.indexOf("files released") > 4);
    assert.equal(run.isCurrent(), false);
    await assert.rejects(call("T1"));
    const settled = [...trace];
    await disposeInstanceManager(manager);
    assert.equal(manager.list().some((row) => row.id === id && row.lifecycle === "alive"), false);
    assert.deepEqual(trace, settled);
  });
});

test("manager lane: losing the observation generation ends the lane but not the run or its child", async () => {
  await withHostedLane(async ({ manager, id, trace, call }) => {
    const capture = manager.nativeStatusCapture(id);
    assert.ok(capture);
    capture.invalidate();
    assert.deepEqual(trace, LANE_END);
    await assert.rejects(call("T1"));
    assert.equal(manager.list().find((row) => row.id === id)?.lifecycle, "alive");
  });
});

/* ------------------------------------------------------- the Claude inbox slot */

/**
 * Owner tests for one run's native Claude inbox slot. They drive the real slot over a fake
 * row, in the manager's order. The Linux rule's endpoint capture is settled by hand, and the
 * macOS rule runs the real proof over a fake namespace, so every case runs on every platform.
 */

const TOKEN = "synthetic-hook-token-0001";
const SOCKET = "/run/synthetic/inbox.sock";
const ENDPOINT: ClaudeInboxEndpointIdentity = { dev: 1n, ino: 2n, uid: 1000 };
const VERSION = "2.1.336";
const verified = (version: string = VERSION): object => ({ claudeInboxCompatibility: { compatibility: "verified", version } });

function announcement(session: string, socketPath = SOCKET): ClaudeInboxAnnouncementCandidate {
  const candidate = selectClaudeInboxAnnouncement("claude", { hook_event_name: "SessionStart", session_id: session },
    { [CLAUDE_INBOX_SOCKET_ENV]: socketPath, [CLAUDE_INBOX_TOKEN_ENV]: TOKEN }, "linux");
  assert.ok(candidate);
  return candidate;
}

function windowsAnnouncement(session: string): WindowsClaudeDaemonInboxAnnouncementCandidate {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", { hook_event_name: "SessionStart", session_id: session },
    { [CLAUDE_INBOX_SOCKET_ENV]: "\\\\.\\pipe\\LOCAL\\synthetic-inbox", [CLAUDE_INBOX_TOKEN_ENV]: TOKEN }, "win32");
  assert.ok(candidate);
  return candidate;
}

async function until(reached: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!reached()) {
    assert.ok(performance.now() < deadline, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Which endpoint rule the slot binds by, for one test. */
function useRule(t: TestContext, platform: "linux" | "darwin"): void {
  setClaudeInboxPlatformForTests(platform);
  t.after(() => setClaudeInboxPlatformForTests(undefined));
}

/** A continuity owner's answers, as the slot reads them. */
class Continuity {
  undecided = false;
  provider: string | undefined;
  readonly held = new Map<string, string>();
  readonly forks = new Set<string>();
  constructor(readonly log: string[]) {}
  addresses(sessionId: string): boolean { return this.provider === sessionId; }
  holdInbox(sessionId: string, inbox: { readonly kind: string }): boolean {
    if (!this.forks.has(sessionId)) return false;
    this.held.set(sessionId, inbox.kind);
    return true;
  }
  publishRoute(announced?: { readonly sessionId: string }, windows?: { readonly sessionId: string }): void {
    this.log.push(windows === undefined ? `published ${announced?.sessionId}` : `published windows ${windows.sessionId}`);
  }
}

class InboxRow {
  readonly log: string[] = [];
  readonly captures: { readonly path: string; readonly settle: (endpoint?: ClaudeInboxEndpointIdentity) => void }[] = [];
  readonly slot: NativeClaudeInboxSlot;
  fences = true;
  generation = 1;
  live = false;
  conversationId: string | undefined;
  managed = false;
  continuity: Continuity | undefined;

  constructor(descriptor: unknown = verified()) {
    const host: ClaudeInboxHost = {
      runCurrent: () => this.fences,
      observerGeneration: () => this.generation,
      identity: () => ({ conversationId: this.conversationId, live: this.live }),
      continuity: () => this.continuity,
      windowsManaged: () => this.managed,
      changed: () => { this.log.push("changed"); },
    };
    this.slot = new NativeClaudeInboxSlot({
      workspace: SPACE, host, onBind: (event) => { this.log.push(event); },
      captureEndpoint: (path) => new Promise((settle) => { this.captures.push({ path, settle }); }),
    });
    if (descriptor !== null) this.slot.applyReceipt(descriptor, true);
  }

  /** The row's identity channel: `live` moves before the slot hears of it, the id after. */
  accept(conversationId: string): void {
    this.live = true;
    this.slot.identityAccepted(conversationId);
    this.conversationId = conversationId;
    if (this.continuity !== undefined) this.continuity.provider = conversationId;
  }

  lose(): void {
    this.live = false;
    this.slot.identityLost();
  }

  /** One root start through the slot; `during` is what the observer does with it. */
  start(session: string, during: () => void = () => this.accept(session), fields: Partial<NativeHookEvent> = {}): boolean {
    this.slot.clearPendingStart();
    const start = this.slot.beginHook(hook({ hook_event_name: "SessionStart", session_id: session, cwd: SPACE, ...fields }), false);
    if (start === undefined) return false;
    during();
    this.slot.endHook(start);
    const accepted = this.slot.startAccepted(start);
    this.slot.commitStart(start);
    return accepted;
  }

  end(session: string, scopeEnded = false, fields: Partial<NativeHookEvent> = {}): void {
    this.slot.clearPendingStart();
    assert.equal(this.slot.beginHook(hook({ hook_event_name: "SessionEnd", session_id: session, ...fields }), scopeEnded), undefined);
  }

  /** Settle the newest endpoint capture and let the bind attempt finish. */
  async settle(endpoint: ClaudeInboxEndpointIdentity | undefined = ENDPOINT, index = this.captures.length - 1): Promise<void> {
    this.captures[index]!.settle(endpoint);
    await new Promise((resolve) => setImmediate(resolve));
  }

  async bind(session: string): Promise<NonNullable<ReturnType<NativeClaudeInboxSlot["sender"]>>> {
    assert.equal(this.start(session), true);
    this.slot.announce(announcement(session));
    await this.settle();
    const sender = this.slot.sender();
    assert.ok(sender);
    return sender;
  }

  get reason(): string | undefined { return this.slot.loss()?.reason; }
  takeLog(): string[] { return this.log.splice(0); }
}

test("inbox receipt: only a verified supported version beside a kept lane keeps the slot, and the version outlives it", () => {
  const refused: readonly (readonly [string, unknown, boolean])[] = [
    ["no descriptor", null, true],
    ["a silent provider", {}, true],
    ["a declined receipt", { claudeInboxCompatibility: { compatibility: "declined", version: VERSION } }, true],
    ["a malformed receipt", { claudeInboxCompatibility: [verified()] }, true],
    ["an old CLI", verified("2.1.329"), true],
    ["a prerelease", verified("2.1.336-beta.1"), true],
    ["a lane that was not kept", verified(), false],
  ];
  for (const [what, descriptor, kept] of refused) {
    const row = new InboxRow(null);
    assert.deepEqual([row.slot.revoked, row.reason], [false, "version-unverified"], what);
    row.slot.applyReceipt(descriptor, kept);
    assert.deepEqual([row.slot.revoked, row.slot.verifiedVersion, row.reason], [true, undefined, "inbox-revoked"], what);
    row.slot.applyReceipt(verified(), true);
    assert.equal(row.slot.verifiedVersion, undefined, `${what}: a revoked slot takes no later receipt`);
  }
  const row = new InboxRow();
  assert.deepEqual([row.slot.revoked, row.slot.verifiedVersion, row.reason], [false, VERSION, "unbound"]);
  row.slot.revoke();
  assert.deepEqual([row.slot.revoked, row.slot.verifiedVersion], [true, VERSION], "clear recovery still reads the child's version");
});

test("inbox start: only an identity accepted inside that exact dispatch backs an announcement", async (t) => {
  useRule(t, "linux");
  const unproved: readonly (readonly [string, (row: InboxRow) => void])[] = [
    ["a silent observer", (row) => { row.accept(A); assert.equal(row.start(A, () => undefined), false); }],
    ["another identity", (row) => { assert.equal(row.start(A, () => row.accept(B)), false); row.accept(A); }],
    ["an identity after the dispatch", (row) => { assert.equal(row.start(A, () => undefined), false); row.accept(A); }],
    ["a child's start", (row) => { assert.equal(row.start(A, undefined, { agent_id: "child" }), false); row.accept(A); }],
    ["another provider's start", (row) => { assert.equal(row.start(A, undefined, { backend: "codex" }), false); row.accept(A); }],
    ["a start without a workspace", (row) => { assert.equal(row.start(A, undefined, { cwd: undefined }), false); row.accept(A); }],
  ];
  for (const [what, act] of unproved) {
    const row = new InboxRow();
    act(row);
    row.slot.announce(announcement(A));
    assert.deepEqual([row.captures.length, row.takeLog(), row.reason], [0, [], "unbound"], what);
  }

  const row = new InboxRow();
  const sender = await row.bind(A);
  assert.equal(row.start(A, () => undefined), false);
  assert.equal(row.slot.sender(), sender, "an unaccepted repeat leaves the binding exactly as it was");

  let outer: ClaudeInboxStart | undefined;
  const nested = new InboxRow();
  outer = nested.slot.beginHook(hook({ hook_event_name: "SessionStart", session_id: A, cwd: SPACE }), false);
  assert.equal(nested.start(B), true);
  nested.accept(A);
  assert.ok(outer);
  nested.slot.endHook(outer);
  assert.equal(nested.slot.startAccepted(outer), false, "an interrupted dispatch gets no later verdict");

  const spent = new InboxRow();
  const start = spent.slot.beginHook(hook({ hook_event_name: "SessionStart", session_id: A, cwd: SPACE }), false)!;
  assert.deepEqual([Object.keys(start), Object.isFrozen(start)], [["sessionId"], true]);
  spent.accept(A);
  spent.slot.endHook(start);
  spent.slot.commitStart(start);
  spent.slot.clearPendingStart();
  spent.slot.commitStart(start);
  spent.slot.announce(announcement(A));
  assert.equal(spent.captures.length, 0, "a start is committed once");
});

test("inbox announcement: every mismatch binds and publishes nothing, and spends the start", (t) => {
  useRule(t, "linux");
  const cases: readonly (readonly [string, (row: InboxRow) => ClaudeInboxAnnouncementCandidate | void])[] = [
    ["another delivery first", (row) => { row.slot.clearPendingStart(); }],
    ["another session", () => announcement(B)],
    ["a copied candidate", () => ({ ...announcement(A) })],
    ["a newer observation generation", (row) => { row.generation += 1; }],
    ["a conversation that is not live", (row) => { row.live = false; }],
    ["another accepted conversation", (row) => { row.conversationId = B; }],
    ["fallen run fences", (row) => { row.fences = false; }],
  ];
  for (const [what, act] of cases) {
    const row = new InboxRow();
    row.continuity = new Continuity(row.log);
    row.start(A);
    row.slot.announce(act(row) ?? announcement(A));
    Object.assign(row, { generation: 1, live: true, conversationId: A, fences: true });
    row.slot.announce(announcement(A));
    assert.deepEqual([row.captures.length, row.takeLog(), row.reason], [0, [], "unbound"], what);
  }
  const elsewhere = new InboxRow();
  assert.equal(elsewhere.start(A, undefined, { cwd: "/elsewhere" }), true);
  elsewhere.slot.announce(announcement(A));
  assert.equal(elsewhere.captures.length, 0, "the start must name the row's own workspace");
});

test("inbox binding: the route is published first, the sender appears once, and one object serves the binding", async (t) => {
  useRule(t, "linux");
  const row = new InboxRow();
  row.continuity = new Continuity(row.log);
  row.start(A);
  row.slot.announce(announcement(A));
  assert.deepEqual(row.takeLog(), [`published ${A}`, "started"]);
  assert.deepEqual([row.captures[0]!.path, row.slot.sender(), row.slot.bindingPending, row.reason], [SOCKET, undefined, true, "binding-pending"]);
  await row.settle();
  assert.deepEqual(row.takeLog(), ["bound"], "a POSIX bind is not a row change");
  const sender = row.slot.sender()!;
  assert.deepEqual([sender.conversationId, sender.isCurrent(), row.slot.sender(), row.slot.bindingPending, row.reason], [A, true, sender, false, undefined]);
  assert.equal(Object.isFrozen(sender), true);
  for (const shown of [inspect(sender, { depth: 8, showHidden: true }), JSON.stringify(sender), inspect(row.slot, { depth: 8, showHidden: true })]) {
    assert.equal(shown.includes(TOKEN) || shown.includes(SOCKET), false);
  }

  row.fences = false;
  assert.deepEqual([row.slot.sender(), sender.isCurrent(), row.reason], [undefined, false, "run-not-current"]);
  row.fences = true;
  assert.equal(row.slot.sender(), sender, "a fence is read at call time and ends nothing by itself");
  row.conversationId = B;
  assert.equal(row.reason, "conversation-changed");
  row.live = false;
  assert.equal(row.reason, "conversation-not-live");
});

test("inbox binding: a stale capture never lands and never touches its successor", async (t) => {
  useRule(t, "linux");
  const row = new InboxRow();
  row.start(A);
  row.slot.announce(announcement(A));
  row.start(B);
  row.slot.announce(announcement(B));
  assert.equal(row.captures.length, 2);
  await row.settle(ENDPOINT, 0);
  assert.deepEqual([row.slot.sender(), row.reason], [undefined, "binding-pending"], "the successor is still proving");
  await row.settle(ENDPOINT, 1);
  assert.equal(row.slot.sender()?.conversationId, B);
  assert.deepEqual(row.takeLog(), ["started", "started", "dropped", "bound"]);

  const gone = new InboxRow();
  gone.start(A);
  gone.slot.announce(announcement(A));
  gone.fences = false;
  await gone.settle();
  gone.fences = true;
  assert.deepEqual([gone.slot.sender(), gone.reason], [undefined, "dropped-endpoint-unavailable"], "every fence is proved again after the capture");

  const before = Date.now();
  const missing = new InboxRow();
  missing.start(A);
  missing.slot.announce(announcement(A));
  missing.captures[0]!.settle(undefined);
  await until(() => missing.log.includes("dropped"), "the refused capture settles");
  const loss = missing.slot.loss()!;
  assert.equal(loss.reason, "dropped-endpoint-unavailable");
  assert.ok(loss.lostAt! >= before && loss.lostAt! <= Date.now());
});

test("inbox endings: what drops a binding depends on whether a continuity owner keeps the conversation", async (t) => {
  useRule(t, "linux");
  const cases: readonly (readonly [string, (row: InboxRow) => void, string | undefined, string | undefined])[] = [
    ["its own session's end", (row) => { row.end(A); }, "dropped-session-end", undefined],
    ["an end that ended the scope", (row) => { row.end(A, true); }, "dropped-session-end", "dropped-session-end"],
    ["another session's end", (row) => { row.end(B, true); }, undefined, undefined],
    ["a child's end", (row) => { row.end(A, true, { agent_id: "child" }); }, undefined, undefined],
    ["a lost conversation", (row) => { row.lose(); row.live = true; }, "dropped-conversation-lost", undefined],
    ["another conversation", (row) => { row.accept(B); }, "dropped-conversation-changed", "dropped-conversation-changed"],
    ["the same conversation again", (row) => { row.accept(A); }, undefined, undefined],
    ["an accepted start with no announcement", (row) => { row.start(A); }, "dropped-root-start-unpaired", undefined],
  ];
  for (const [what, act, alone, continued] of cases) {
    for (const [expected, continuity] of [[alone, false], [continued, true]] as const) {
      const row = new InboxRow();
      if (continuity) row.continuity = new Continuity(row.log);
      const sender = await row.bind(A);
      act(row);
      assert.deepEqual([row.reason, row.slot.sender() === sender, sender.isCurrent()], [expected, expected === undefined, expected === undefined],
        `${what}, continuity ${continuity}`);
    }
  }
  const row = new InboxRow();
  row.continuity = new Continuity(row.log);
  const first = await row.bind(A);
  const second = await row.bind(A);
  assert.notEqual(second, first, "a later binding of the same conversation is another sender");
  assert.deepEqual([first.isCurrent(), second.isCurrent()], [false, true]);
});

test("inbox revocation: terminal for a pending start, a start in dispatch, a capture, and a sender", async (t) => {
  useRule(t, "linux");
  const bound = new InboxRow();
  const sender = await bound.bind(A);
  bound.slot.revoke();
  bound.slot.revoke();
  assert.deepEqual([bound.slot.sender(), sender.isCurrent(), bound.reason], [undefined, false, "inbox-revoked"]);
  assert.equal(bound.start(A), false, "a revoked slot opens no start");

  const capturing = new InboxRow();
  capturing.start(A);
  capturing.slot.announce(announcement(A));
  capturing.slot.revoke();
  await capturing.settle();
  assert.deepEqual([capturing.slot.sender(), capturing.takeLog()], [undefined, ["started", "dropped"]]);

  const pending = new InboxRow();
  pending.start(A);
  pending.slot.revoke();
  pending.slot.announce(announcement(A));
  assert.equal(pending.captures.length, 0);

  const dispatching = new InboxRow();
  assert.equal(dispatching.start(A, () => { dispatching.accept(A); dispatching.slot.revoke(); }), false);
});

test("inbox fork: an undecided successor pauses the sender, and its late announcement binds only after promotion", async (t) => {
  useRule(t, "linux");
  const row = new InboxRow();
  const continuity = new Continuity(row.log);
  row.continuity = continuity;
  const sender = await row.bind(A);
  row.takeLog();

  // The fork's start is screened before the slot sees it, so its announcement finds no start.
  continuity.undecided = true;
  continuity.forks.add(B);
  row.slot.clearPendingStart();
  row.slot.announce(announcement(B));
  assert.deepEqual([...continuity.held], [[B, "inbox"]]);
  assert.deepEqual([row.slot.sender(), sender.isCurrent(), row.captures.length, row.takeLog()], [undefined, false, 1, []]);

  continuity.undecided = false;
  assert.equal(row.slot.sender(), sender, "a rejected fork gives the same sender back");

  continuity.forks.clear();
  row.start(B);
  assert.deepEqual([row.reason, sender.isCurrent()], ["dropped-conversation-changed", false]);
  row.slot.announce(announcement(B));
  await row.settle();
  assert.equal(row.slot.sender()?.conversationId, B);
  assert.deepEqual(row.takeLog(), [`published ${B}`, "started", "bound"]);

  continuity.forks.add(C);
  row.fences = false;
  row.slot.announce(announcement(C));
  assert.equal(continuity.held.has(C), false, "a run that is not current holds nothing");
});

/* The macOS rule, over a fake namespace whose objects never change unless a case changes them. */

const DARWIN_UID = 501;
const DARWIN_SOCKET = "/private/tmp/synthetic/i.sock";

class DarwinSpace {
  readonly #modes: Readonly<Record<string, readonly [mode: bigint, uid: bigint]>> = {
    "/": [0o040755n, 0n], "/bin/ls": [0o100755n, 0n], "/private": [0o040755n, 0n], "/private/tmp": [0o041777n, 0n],
    "/private/tmp/synthetic": [0o040700n, BigInt(DARWIN_UID)], [DARWIN_SOCKET]: [0o140600n, BigInt(DARWIN_UID)],
  };
  /** Each whole proof looks the listing tool up once, first. */
  proofs = 0;
  socketIno = 900n;
  signal: AbortSignal | undefined;
  onSocketListed: () => void | Promise<void> = () => undefined;

  constructor(t: TestContext) {
    useRule(t, "darwin");
    setClaudeInboxDarwinProofSeamsForTests({
      getuid: () => DARWIN_UID,
      fs: {
        lstat: async (path) => {
          if (path === "/bin/ls") this.proofs += 1;
          const [mode, uid] = this.#entry(path);
          return { dev: 1n, ino: this.#ino(path), uid, mode };
        },
        readlink: async () => { throw new Error("no links here"); },
      },
      aclExecutor: async (_tool, args, options) => {
        const path = args.at(-1)!;
        const [mode] = this.#entry(path);
        const line = `${this.#ino(path)} ${DarwinSpace.#shown(mode)} 1 someone staff 0 Jan 1 00:00 ${path}\n`;
        this.signal = options.signal;
        if (path === DARWIN_SOCKET) await this.onSocketListed();
        return { status: "exited", exitCode: 0, stdout: Buffer.from(line) };
      },
    });
    t.after(() => setClaudeInboxDarwinProofSeamsForTests(undefined));
  }

  #entry(path: string): readonly [bigint, bigint] {
    const entry = this.#modes[path];
    if (entry === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return entry;
  }

  #ino(path: string): bigint { return path === DARWIN_SOCKET ? this.socketIno : BigInt(Object.keys(this.#modes).indexOf(path) + 10); }

  static #shown(mode: bigint): string {
    const kind = mode >> 12n === 0o04n ? "d" : mode >> 12n === 0o14n ? "s" : "-";
    const bits = [..."rwxrwxrwx"].map((letter, index) => ((mode >> BigInt(8 - index)) & 1n) === 1n ? letter : "-").join("");
    return `${kind}${(mode & 0o1000n) === 0n ? bits : `${bits.slice(0, 8)}t`}`;
  }
}

const darwinPending = (session = A): InboxRow => {
  const row = new InboxRow();
  row.continuity = new Continuity(row.log);
  row.start(session);
  row.takeLog();
  row.slot.announce(announcement(session, DARWIN_SOCKET));
  return row;
};

test("inbox macOS: the proof binds without the Linux capture, and a kept end still retires a pending proof", async (t) => {
  const space = new DarwinSpace(t);
  const row = darwinPending();
  await until(() => row.log.length === 3, "the proof settles");
  assert.deepEqual(row.takeLog(), [`published ${A}`, "started", "bound"]);
  assert.deepEqual([row.captures.length, space.proofs], [0, 1]);
  const sender = row.slot.sender();
  assert.ok(sender);
  row.end(A);
  assert.equal(row.slot.sender(), sender, "a bound sender survives an end that keeps the scope");

  // No await: the end finds the proof's cancellation set by the announcement's own turn.
  const ended = darwinPending();
  ended.end(A);
  assert.equal(ended.reason, "dropped-session-end");
  await until(() => ended.log.includes("dropped"), "the cancelled proof settles");
  assert.deepEqual([ended.slot.sender(), ended.reason], [undefined, "dropped-session-end"], "the late settlement relabels nothing");
});

test("inbox macOS: a dropped binding is detached and labelled before its proof is aborted", async (t) => {
  const space = new DarwinSpace(t);
  for (const [what, act, reason, revoked] of [
    ["a changed conversation", (row: InboxRow) => { row.accept(B); }, "dropped-conversation-changed", false],
    ["a revocation", (row: InboxRow) => { row.slot.revoke(); }, "inbox-revoked", true],
  ] as const) {
    let release: () => void = () => undefined;
    let listed = false;
    space.onSocketListed = () => new Promise<void>((resolve) => { release = resolve; listed = true; });
    const row = darwinPending();
    await until(() => listed, what);
    const seen: unknown[] = [];
    space.signal!.addEventListener("abort", () => { seen.push(row.reason, row.slot.revoked, row.slot.bindingPending); });
    act(row);
    assert.deepEqual(seen, [reason, revoked, false], what);
    release();
    await until(() => row.log.includes("dropped"), `${what} settles`);
    assert.equal(row.slot.sender(), undefined, what);
  }
});

test("inbox macOS: a proof outwaits an undecided fork, then needs one whole proof of the same socket", async (t) => {
  const space = new DarwinSpace(t);
  for (const [what, decide, outcome, proofs] of [
    ["a rejected fork", () => undefined, undefined, 2],
    ["a rejected fork over a replaced socket", () => { space.socketIno += 1n; }, "dropped-sender-create-failed", 2],
    ["a promoted fork", (row: InboxRow) => { row.accept(B); }, "dropped-conversation-changed", 1],
    ["a run that ended meanwhile", (row: InboxRow) => { row.slot.revoke(); }, "inbox-revoked", 1],
  ] as const) {
    space.proofs = 0;
    let paused = false;
    const row = darwinPending();
    space.onSocketListed = () => {
      if (paused) return;
      paused = true;
      row.continuity!.undecided = true;
    };
    await until(() => paused, what);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual([row.slot.bindingPending, row.log.at(-1), space.proofs], [true, "started", 1], `${what}: it waits and proves nothing`);
    decide(row);
    row.continuity!.undecided = false;
    await until(() => row.log.length === 3, `${what} settles`);
    assert.deepEqual([row.reason, row.log.at(-1), space.proofs], [outcome, outcome === undefined ? "bound" : "dropped", proofs], what);
  }
});

/** The Windows pipe callback is minted only on Windows; minting is synchronous and opens nothing. */
function onWindows(act: () => void): void {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: "win32" });
  try {
    act();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("inbox Windows: a mismatch keeps the start, and a mint is published only when fresh, then noticed", () => {
  for (const [persist, log] of [[true, [`published windows ${A}`, "changed"]], [false, ["changed"]]] as const) {
    const row = new InboxRow();
    row.continuity = new Continuity(row.log);
    row.start(A);
    onWindows(() => row.slot.announceWindows(windowsAnnouncement(A), persist));
    assert.deepEqual([row.reason, row.takeLog()], ["unbound", []], "an unmanaged row binds nothing");
    row.managed = true;
    row.continuity.forks.add(B);
    onWindows(() => row.slot.announceWindows(windowsAnnouncement(B), persist));
    assert.deepEqual([[...row.continuity.held], row.reason], [[[B, "windows-inbox"]], "unbound"]);
    onWindows(() => row.slot.announceWindows(windowsAnnouncement(A), persist));
    assert.deepEqual(row.takeLog(), log);
    const sender = row.slot.sender();
    assert.equal(sender?.conversationId, A, "the start outlived another session's announcement");
    onWindows(() => row.slot.announceWindows(windowsAnnouncement(A), persist));
    assert.deepEqual([row.slot.sender(), row.takeLog()], [sender, []], "the start is spent");
    row.live = false;
    assert.equal(sender.isCurrent(), false, "a Windows sender also needs the row's own live conversation");
  }

  const refused = new InboxRow(verified("2.1.330"));
  refused.managed = true;
  refused.continuity = new Continuity(refused.log);
  refused.start(A);
  onWindows(() => refused.slot.announceWindows(windowsAnnouncement(A), true));
  assert.deepEqual([refused.reason, refused.takeLog()], ["dropped-sender-create-failed", []], "a refused mint publishes nothing");
});

test("manager inbox: a clear rebinds on its own announcement, and a stop ends the lane before the slot", async (t) => {
  new DarwinSpace(t);
  // Match the synthetic socket: an unmanaged Windows launch withdraws its inbox before spawn.
  instancesTest.setShutdownPlatform("darwin");
  t.after(() => instancesTest.setShutdownPlatform(undefined));
  const binds: string[] = [];
  instancesTest.setClaudeInboxBindListenerForTests((event) => { binds.push(event); });
  t.after(() => instancesTest.setClaudeInboxBindListenerForTests(undefined));
  await withHostedLane(async ({ manager, id, run, send, announce }) => {
    const reason = (): string | undefined => manager.nativeClaudeInboxSenderLoss(id)?.reason;
    send({ hook_event_name: "SessionStart", session_id: A, source: "compact" });
    send({ hook_event_name: "PreCompact", session_id: A });
    announce(A);
    await until(() => binds.length === 2, "the first binding settles");
    assert.deepEqual(binds, ["started", "bound"], "a PreCompact does not spend the start");
    const first = manager.nativeClaudeInboxSender(id)!;
    assert.equal(manager.nativeManagedClaudeInboxSender(id, A), first);
    send({ hook_event_name: "SessionEnd", session_id: A, reason: "clear" });
    assert.equal(reason(), "dropped-session-end");
    send({ hook_event_name: "SessionStart", session_id: B, source: "clear" });
    send({ hook_event_name: "UserPromptSubmit", session_id: B });
    announce(B);
    assert.equal(binds.length, 2, "any other hook spends it");
    send({ hook_event_name: "SessionStart", session_id: B, source: "compact" });
    announce(B);
    await until(() => binds.length === 4, "the successor binds");
    const second = manager.nativeClaudeInboxSender(id)!;
    assert.deepEqual([second.conversationId, second.isCurrent(), first.isCurrent(), run.isCurrent()], [B, true, false, false]);
  });
  for (const [what, act] of [
    ["a stop", ({ manager, id, exit }: HostedLane) => { void manager.stop(id, { confirmed: true }).catch(() => undefined); exit(); }],
    ["an exit", ({ exit }: HostedLane) => { exit(); }],
    ["a lost observation generation", ({ manager, id }: HostedLane) => { manager.nativeStatusCapture(id)!.invalidate(); }],
  ] as const) {
    await withHostedLane(async (hosted) => {
      const reason = (): string | undefined => hosted.manager.nativeClaudeInboxSenderLoss(hosted.id)?.reason;
      const seen: unknown[] = [];
      hosted.run.signal.addEventListener("abort", () => { seen.push(reason()); });
      assert.equal(reason(), "unbound", what);
      act(hosted);
      assert.deepEqual([seen, reason()], [["run-not-current"], "inbox-revoked"], what);
    });
  }
  await withHostedLane(async ({ manager, id, run, send }) => {
    send({ hook_event_name: "SessionEnd", session_id: A, reason: "logout" });
    assert.deepEqual([run.isCurrent(), manager.nativeClaudeInboxSenderLoss(id)?.reason], [false, "unbound"],
      "the lane's own revocation is not the slot's");
  });
});
