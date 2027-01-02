import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type { NativeClaudeInboxSender } from "../src/session-host/instances";
import type { ClaudeAttachmentForegroundState } from "../src/session-host/native-claude-attachment-status";
import {
  createClaudeWindowsBorrowedInboxSendCapability,
  setClaudeInboxPlatformForTests,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxOutcome,
} from "../src/session-host/native-claude-inbox-delivery";
import type { NativeCodexManagedDeliveryResult } from "../src/session-host/native-codex-managed-delivery";
import type { NativeCodexTuiRootFactsSnapshot } from "../src/session-host/native-codex-tui-root-facts";
import type { NativeMcpLaneScope } from "../src/session-host/native-mcp-lane";
import {
  ClaudePeerRecipient,
  CodexPeerRecipient,
  type CodexPeerSender,
  type NativePeerLane,
} from "../src/session-host/native-peer-recipient";
import type { SessionPeerEnvelope, SessionPeerResult, SessionPeerTarget } from "../src/session-host/session-peer";

/**
 * Owner tests for one run's native peer recipient. They drive the real recipient, target
 * adapter, and Claude sender module over a fake row. Claude deliveries use the borrowed
 * Windows capability with the platform seam, so every case runs the same on every host and
 * touches no socket, file, or child process.
 */

const A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const B = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";

test.before(() => setClaudeInboxPlatformForTests("win32"));
test.after(() => setClaudeInboxPlatformForTests(undefined));

type Scope = { -readonly [K in keyof NativeMcpLaneScope]: NativeMcpLaneScope[K] };
const scopeOf = (conversationId: string, fields: Partial<Scope> = {}): Scope =>
  ({ conversationId, ended: false, correlated: false, ...fields });

function envelope(): SessionPeerEnvelope {
  return {
    from: {
      hostId: `h_${"a".repeat(43)}`, sessionId: `s_${"b".repeat(43)}`, hostName: "host", sessionName: "sender",
      harness: "pi", model: null, workspace: "/synthetic/sender", activity: "idle", available: true,
    },
    to: { hostId: `h_${"a".repeat(43)}`, sessionId: `s_${"c".repeat(43)}` },
    message: "hello peer", messageId: randomUUID(),
  };
}

const send = (target: SessionPeerTarget, message = envelope()): Promise<SessionPeerResult> =>
  target.deliver(message, new AbortController().signal);

function minted(target: SessionPeerTarget | undefined): SessionPeerTarget {
  assert.ok(target, "a target is minted");
  return target;
}

/** The fake row and lane behind either recipient. */
class Row {
  running = true;
  hasLane = true;
  scope: Scope | undefined;
  readonly lane = { revoked: false, codexContinuity: false, claude: undefined as { providerId?: string } | undefined,
    currentScope: (): NativeMcpLaneScope | undefined => this.scope };
  readonly evidence: { id: string; text: string; current: () => boolean }[] = [];

  constructor(scope: Scope) { this.scope = scope; }

  runCurrent(): boolean { return this.running; }
  laneNow(): NativePeerLane | undefined { return this.hasLane ? this.lane : undefined; }
  delivered(id: string, text: string, current: () => boolean): void { this.evidence.push({ id, text, current }); }
}

const SENT: ClaudeWindowsBorrowedInboxOutcome = { disposition: "sent_unconfirmed", bytesWritten: 1 };

class ClaudeRow extends Row {
  bound: NativeClaudeInboxSender | undefined;
  managed: NativeClaudeInboxSender | undefined;
  senderCurrent = true;
  /** Runs inside the inbox sender's own currency read, before the peer guard beside the handoff. */
  onSenderRead: () => void = () => undefined;
  /** Runs inside the transport's own currency read, before its last guard ahead of the write. */
  onTransportRead: () => void = () => undefined;
  /** The borrowed transport. Each call is one started attempt. */
  transport: (budget: ClaudeWindowsBorrowedInboxBudget) => Promise<ClaudeWindowsBorrowedInboxOutcome> = async () => SENT;
  readonly attempts: string[] = [];
  /** How often the sender module was asked to send or mint, whether or not an attempt started. */
  transportReads = 0;
  readonly recipient: ClaudePeerRecipient;

  constructor(scope = scopeOf(A), providerId = scope.conversationId) {
    super(scope);
    if (providerId !== scope.conversationId) this.lane.claude = { providerId };
    this.bound = this.managed = this.sender(providerId);
    this.recipient = new ClaudePeerRecipient({
      runCurrent: () => this.runCurrent(), lane: () => this.laneNow(),
      delivered: (id, text, current) => this.delivered(id, text, current),
      boundSender: () => this.bound, managedSender: () => this.managed,
      model: (id) => `model-${id.slice(0, 4)}`,
    });
  }

  sender(conversationId: string): NativeClaudeInboxSender {
    const minting = createClaudeWindowsBorrowedInboxSendCapability({
      launchId: "launch-0001-0001-0001", sessionId: conversationId, claudeVersion: "2.1.345",
      isCurrent: () => { this.transportReads += 1; this.onTransportRead(); return true; },
      send: (text, budget) => { this.attempts.push(text); return this.transport(budget); },
    });
    assert.ok(minting.ok);
    return Object.freeze({
      conversationId, capability: minting.capability,
      isCurrent: () => { this.onSenderRead(); return this.senderCurrent; },
    });
  }

  daemon(state: ClaudeAttachmentForegroundState | undefined, providerId = A): void {
    assert.ok(this.scope);
    this.recipient.daemonObserved(this.scope, providerId, state);
  }
}

/* ------------------------------------------------------------ Claude wait evidence */

test("Claude recipient: a wait on either channel refuses, one explicit clear admits, and two unknowns never do", async () => {
  const daemons = ["unpolled", "unavailable", "idle", "busy", "waiting"] as const;
  for (const hook of [null, false, true]) {
    for (const daemon of daemons) {
      const row = new ClaudeRow();
      row.recipient.hookObserved(hook);
      if (daemon !== "unpolled") row.daemon(daemon === "unavailable" ? undefined : daemon);
      const admitted = hook !== true && daemon !== "waiting" && (hook === false || daemon === "idle" || daemon === "busy");
      const target = minted(row.recipient.target());
      const name = `hook ${hook}, daemon ${daemon}`;
      assert.equal(target.current(), true, `${name}: a blocked row stays discoverable`);
      assert.equal(target.available, admitted, name);
      assert.equal(await send(target), admitted ? "claude_inbox_delivered" : "refused", name);
      assert.equal(row.attempts.length, admitted ? 1 : 0, name);
    }
  }
});

test("Claude recipient: an observed daemon wait survives unavailable polls until the daemon itself clears it", async () => {
  const row = new ClaudeRow();
  row.recipient.hookObserved(false);
  const target = minted(row.recipient.target());
  for (const clear of ["idle", "busy"] as const) {
    row.daemon("waiting");
    row.daemon(undefined);
    row.daemon(undefined);
    row.recipient.hookObserved(false);
    assert.equal(target.available, false, "neither a lost poll nor the other channel's clear ends the wait");
    assert.equal(await send(target), "refused");
    row.daemon(clear);
    assert.equal(target.available, true, clear);
  }
  row.recipient.hookObserved(null);
  row.daemon(undefined);
  assert.equal(target.available, false, "an unavailable poll does not keep an old clear");
  assert.equal(row.attempts.length, 0);
});

test("Claude recipient: daemon evidence governs only its exact scope object and provider root", () => {
  const first = scopeOf(A);
  const row = new ClaudeRow(first);
  row.recipient.hookObserved(false);
  row.daemon("waiting");
  assert.equal(minted(row.recipient.target()).available, false);

  row.scope = scopeOf(A);
  assert.equal(minted(row.recipient.target()).available, true, "an equal conversation in a new scope inherits no wait");
  row.daemon(undefined);
  row.recipient.hookObserved(null);
  assert.equal(minted(row.recipient.target()).available, false, "nor does the old scope's wait stick to it as a clear");

  row.daemon("idle", B);
  assert.equal(minted(row.recipient.target()).available, false, "a clear for another provider root says nothing here");
  row.daemon("idle");
  assert.equal(minted(row.recipient.target()).available, true);

  row.scope = first;
  assert.equal(minted(row.recipient.target()).available, false, "evidence for a later scope does not reach back");
});

test("Claude recipient: losing the hook census leaves it unknown, whatever it last said", () => {
  const row = new ClaudeRow();
  const target = minted(row.recipient.target());
  row.recipient.hookObserved(false);
  assert.equal(target.available, true);
  row.recipient.hookLost();
  assert.equal(target.available, false, "a lost clear is not a clear");
  row.recipient.hookObserved(true);
  row.recipient.hookLost();
  row.daemon("idle");
  assert.equal(target.available, true, "a lost wait no longer refuses beside the daemon's explicit clear");
  row.recipient.hookObserved(true);
  assert.equal(target.available, false);
});

/* ------------------------------------------------------- Claude identity and staleness */

test("Claude recipient: the target is the provider root, never the managed owner's logical id", async () => {
  const row = new ClaudeRow(scopeOf(A, { peerTranscript: { key: "transcript-1" } }), B);
  row.daemon("idle", A);
  const target = minted(row.recipient.target());
  assert.equal(target.conversationId, B);
  assert.equal(target.transcriptKey, "transcript-1");
  assert.equal(target.model, `model-${B.slice(0, 4)}`);
  assert.equal(target.available, false, "evidence under the logical id does not govern the provider root");
  row.daemon("idle", B);
  assert.equal(await send(target), "claude_inbox_delivered");
  assert.equal(row.evidence[0]?.id, B);
});

test("Claude recipient: no target without a proved root, transcript, and sender for that root", () => {
  const cases: Record<string, (row: ClaudeRow) => void> = {
    "no lane": (row) => { row.hasLane = false; },
    "run fence down": (row) => { row.running = false; },
    "lane revoked": (row) => { row.lane.revoked = true; },
    "no current scope": (row) => { row.scope = undefined; },
    "transcript rebound pending": (row) => { row.scope = scopeOf(A, { peerTranscript: null }); },
    "nothing bound": (row) => { row.bound = undefined; },
    "bound to another provider root": (row) => { row.bound = row.sender(B); },
    "owner route undecided": (row) => { row.managed = undefined; },
    "sender not current": (row) => { row.senderCurrent = false; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const row = new ClaudeRow();
    row.recipient.hookObserved(false);
    assert.ok(row.recipient.target(), name);
    change(row);
    assert.equal(row.recipient.target(), undefined, name);
  }
});

/** Every way a minted target goes stale. None may hand anything to the transport afterwards. */
const CLAUDE_STALE: Record<string, (row: ClaudeRow) => void> = {
  "run replaced or stopped": (row) => { row.running = false; },
  "lane revoked": (row) => { row.lane.revoked = true; },
  "scope replaced by an equal one": (row) => { row.scope = scopeOf(A, { peerTranscript: row.scope?.peerTranscript }); },
  "transcript suspended": (row) => { row.scope!.peerTranscript = null; },
  "transcript rebound to an equal key": (row) => { row.scope!.peerTranscript = { key: "transcript-1" }; },
  "provider root moved to a fork": (row) => { row.lane.claude = { providerId: B }; },
  "inbox bound to another session": (row) => { row.bound = row.sender(B); },
  "sender replaced for the same session": (row) => { row.bound = row.managed = row.sender(A); },
};

test("Claude recipient: a captured target goes stale with its run, lane, scope, transcript, provider root, or sender", async () => {
  for (const [name, change] of Object.entries(CLAUDE_STALE)) {
    const row = new ClaudeRow(scopeOf(A, { peerTranscript: { key: "transcript-1" } }));
    row.recipient.hookObserved(false);
    const target = minted(row.recipient.target());
    change(row);
    assert.equal(target.current(), false, name);
    assert.equal(target.available, false, name);
    assert.equal(target.model, null, name);
    assert.equal(await send(target), "unavailable", name);
    assert.equal(row.attempts.length, 0, name);
  }
});

/* ------------------------------------------------------------ Claude transport handoff */

const CLAUDE_WAITS: Record<string, (row: ClaudeRow) => void> = {
  "hook question": (row) => { row.recipient.hookObserved(true); },
  "daemon wait": (row) => { row.daemon("waiting"); },
  "daemon wait, then an unavailable poll": (row) => { row.daemon("waiting"); row.daemon(undefined); },
  "both channels unknown": (row) => { row.recipient.hookLost(); },
};

test("Claude recipient: a wait that opens beside the handoff starts no transport attempt", async () => {
  for (const edge of ["onSenderRead", "onTransportRead"] as const) {
    for (const [name, open] of Object.entries(CLAUDE_WAITS)) {
      const row = new ClaudeRow();
      row.recipient.hookObserved(false);
      const target = minted(row.recipient.target());
      row[edge] = () => open(row);
      const reads = row.transportReads;
      assert.equal(await send(target), "refused", `${edge}: ${name}`);
      assert.equal(row.attempts.length, 0, `${edge}: ${name}`);
      assert.equal(row.transportReads - reads, edge === "onSenderRead" ? 0 : 1,
        `${edge}: ${name}: a wait seen before the handoff never reaches the sender module`);
    }
  }
});

test("Claude recipient: the guard the transport reads at its write edge sees waits and a stale target", async () => {
  for (const [name, change] of Object.entries({ ...CLAUDE_WAITS, ...CLAUDE_STALE })) {
    const row = new ClaudeRow(scopeOf(A, { peerTranscript: { key: "transcript-1" } }));
    row.recipient.hookObserved(false);
    let connected = (): void => undefined;
    const connecting = new Promise<void>((resolve) => { connected = resolve; });
    const guards: (boolean | undefined)[] = [];
    row.transport = async ({ preWriteGuard }) => {
      guards.push(preWriteGuard?.());
      await connecting;
      guards.push(preWriteGuard?.());
      return guards[1] === true ? SENT : { disposition: "refused", reason: "not_current" };
    };
    const attempt = send(minted(row.recipient.target()));
    assert.equal(row.attempts.length, 1, `${name}: the handoff starts in the caller's own turn`);
    change(row);
    connected();
    assert.equal(await attempt, "refused", name);
    assert.deepEqual(guards, [true, false], name);
    assert.equal(row.attempts.length, 1, `${name}: no second attempt`);
    assert.equal(row.evidence.length, 0, name);
  }
});

test("Claude recipient: each transport outcome is reported once, and only a complete write is evidence", async () => {
  const cases: [string, () => Promise<ClaudeWindowsBorrowedInboxOutcome>, SessionPeerResult][] = [
    ["complete write", async () => SENT, "claude_inbox_delivered"],
    ["refused", async () => ({ disposition: "refused", reason: "connect_failed" }), "refused"],
    ["unknown", async () => ({ disposition: "unknown", reason: "disconnected" }), "unknown"],
    ["rejected", async () => { throw new Error("pipe"); }, "unknown"],
  ];
  for (const [name, transport, expected] of cases) {
    const row = new ClaudeRow();
    row.recipient.hookObserved(false);
    row.transport = transport;
    assert.equal(await send(minted(row.recipient.target())), expected, name);
    assert.equal(row.attempts.length, 1, name);
    assert.equal(row.evidence.length, expected === "claude_inbox_delivered" ? 1 : 0, name);
    const [evidence] = row.evidence;
    if (evidence === undefined) continue;
    assert.deepEqual([evidence.id, evidence.text, evidence.current()], [A, row.attempts[0], true]);
    row.scope = scopeOf(A);
    assert.equal(evidence.current(), false, "the evidence falls with the target that produced it");
  }
});

/* ------------------------------------------------------------------------------ Codex */

const bound = (fields: Partial<NativeCodexTuiRootFactsSnapshot> = {}): NativeCodexTuiRootFactsSnapshot =>
  ({ phase: "bound", connectionId: "relay-1", rootThreadId: A, asyncInput: "none", ...fields });
const composed = (outcome: Extract<NativeCodexManagedDeliveryResult, { route: "composed" }>["outcome"]): NativeCodexManagedDeliveryResult =>
  ({ route: "composed", outcome, delivery: outcome.delivery, socketClosed: Promise.resolve() });
const STEERED = composed({ route: "duplicate", delivery: "sent-unconfirmed" });
const DECLINED: NativeCodexManagedDeliveryResult = { route: "precheck-declined", reason: "not-current", delivery: "not-delivered" };

type CodexRequest = Parameters<CodexPeerSender["deliver"]>[0];

class CodexRow extends Row {
  pending = false;
  facts: (() => NativeCodexTuiRootFactsSnapshot) | undefined = () => bound();
  callback: CodexPeerSender | undefined;
  startup: CodexPeerSender | undefined;
  discovery = false;
  senderCurrent = true;
  transport: (request: CodexRequest) => Promise<NativeCodexManagedDeliveryResult> = async () => STEERED;
  readonly requests: CodexRequest[] = [];
  readonly startupScopes: { scope: NativeMcpLaneScope; current: () => boolean }[] = [];
  readonly recipient = new CodexPeerRecipient({
    runCurrent: () => this.runCurrent(), lane: () => this.laneNow(),
    delivered: (id, text, current) => this.delivered(id, text, current),
    pendingInput: () => this.pending,
    rootFacts: () => this.facts && { current: this.facts, peerModel: (connection, thread) => `${connection}:${thread.slice(0, 4)}` },
    callbackSender: () => this.callback,
    startupSender: (scope, current) => { this.startupScopes.push({ scope, current }); return this.startup; },
    discoveryProved: (scope) => this.discovery && scope === this.scope,
  });

  constructor() {
    super(scopeOf(A));
    this.callback = this.sender(A);
  }

  sender(conversationId: string): CodexPeerSender {
    return {
      conversationId, isCurrent: () => this.senderCurrent,
      deliver: (request) => { this.requests.push(request); return this.transport(request); },
    };
  }
}

test("Codex recipient: only an explicitly empty question queue on this exact root admits a message", async () => {
  const cases: [string, (row: CodexRow) => void, boolean][] = [
    ["bound root, no question", () => undefined, true],
    ["candidate root, no question", (row) => { row.facts = () => ({ phase: "candidate", candidateThreadId: A, asyncInput: "none" }); }, true],
    ["row decision pending", (row) => { row.pending = true; }, false],
    ["async question pending", (row) => { row.facts = () => bound({ asyncInput: "pending" }); }, false],
    ["async question unknown", (row) => { row.facts = () => bound({ asyncInput: "unknown" }); }, false],
    ["chat dismissed", (row) => { row.facts = () => bound({ asyncInput: "chat-dismissed" }); }, false],
    ["queue not published", (row) => { row.facts = () => bound({ asyncInput: undefined }); }, false],
    ["another bound root", (row) => { row.facts = () => bound({ rootThreadId: B }); }, false],
    ["another candidate", (row) => { row.facts = () => ({ phase: "candidate", candidateThreadId: B, asyncInput: "none" }); }, false],
    ["relay reconnecting", (row) => { row.facts = () => bound({ phase: "reconnecting" }); }, false],
    ["no facts", (row) => { row.facts = undefined; }, false],
    ["unreadable facts", (row) => { row.facts = () => { throw new Error("relay"); }; }, false],
  ];
  for (const [name, change, admitted] of cases) {
    const row = new CodexRow();
    change(row);
    const target = minted(row.recipient.target());
    assert.equal(target.available, admitted, name);
    assert.equal(await send(target), admitted ? "accepted" : "refused", name);
    assert.equal(row.requests.length, admitted ? 1 : 0, name);
  }
});

test("Codex recipient: the human guard travels to the write edge under the message's own id, and nothing is retried", async () => {
  const waits: Record<string, (row: CodexRow) => void> = {
    "row decision": (row) => { row.pending = true; },
    "async question": (row) => { row.facts = () => bound({ asyncInput: "pending" }); },
    "facts lost": (row) => { row.facts = undefined; },
  };
  for (const [name, open] of Object.entries(waits)) {
    const row = new CodexRow();
    let connected = (): void => undefined;
    const connecting = new Promise<void>((resolve) => { connected = resolve; });
    const guards: (boolean | undefined)[] = [];
    row.transport = async ({ extraCurrent }) => {
      guards.push(extraCurrent?.());
      await connecting;
      guards.push(extraCurrent?.());
      return guards[1] === true ? STEERED : DECLINED;
    };
    const message = envelope();
    const attempt = send(minted(row.recipient.target()), message);
    assert.equal(row.requests.length, 1, name);
    open(row);
    connected();
    assert.equal(await attempt, "unavailable", name);
    assert.deepEqual(guards, [true, false], name);
    assert.deepEqual(row.requests.map((request) => request.clientUserMessageId), [message.messageId], name);
    assert.equal(row.evidence.length, 0, name);
  }
});

test("Codex recipient: provider outcomes stay exact after one attempt", async () => {
  const cases: [string, () => Promise<NativeCodexManagedDeliveryResult>, SessionPeerResult][] = [
    ["steered", async () => STEERED, "accepted"],
    ["turn started", async () => composed({ route: "duplicate", delivery: "turn-started" }), "accepted"],
    ["nothing written", async () => composed({ route: "declined", reason: "facts-unknown", delivery: "not-delivered" }), "refused"],
    ["fault after a possible write", async () => composed({ route: "fault", delivery: "unknown" }), "unknown"],
    ["not current", async () => DECLINED, "unavailable"],
    ["user stopped", async () => ({ route: "precheck-declined", reason: "user-stopped", delivery: "not-delivered" }), "refused"],
    ["rejected", async () => { throw new Error("socket"); }, "unknown"],
  ];
  for (const [name, transport, expected] of cases) {
    const row = new CodexRow();
    row.transport = transport;
    assert.equal(await send(minted(row.recipient.target())), expected, name);
    assert.equal(row.requests.length, 1, name);
    assert.equal(row.evidence.length, expected === "accepted" ? 1 : 0, name);
  }
});

test("Codex recipient: a startup sender serves only when no callback sender exists, under the target's live fence", async () => {
  const row = new CodexRow();
  const target = minted(row.recipient.target());
  assert.equal(row.startupScopes.length, 0, "a callback sender is preferred");
  row.callback = undefined;
  assert.equal(target.current(), false, "no sender of either kind");
  row.startup = row.sender(A);
  assert.equal(await send(target), "accepted", "the same root is served by the startup sender");
  const asked = row.startupScopes.at(-1)!;
  assert.equal(asked.scope, row.scope);
  assert.equal(asked.current(), true);
  row.callback = row.sender(B);
  assert.equal(target.current(), false, "a callback sender for another thread is not replaced by the startup one");
  row.running = false;
  assert.equal(asked.current(), false, "the fence handed to the startup sender falls with the run");
});

test("Codex recipient: a captured target goes stale with its run, lane, scope, or sender", async () => {
  const cases: Record<string, (row: CodexRow) => void> = {
    "run replaced or stopped": (row) => { row.running = false; },
    "lane revoked": (row) => { row.lane.revoked = true; },
    "scope replaced by an equal one": (row) => { row.scope = scopeOf(A); },
    "scope ended": (row) => { row.scope = undefined; },
    "sender withdrawn": (row) => { row.callback = undefined; },
    "sender not current": (row) => { row.senderCurrent = false; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const row = new CodexRow();
    const target = minted(row.recipient.target());
    assert.equal(target.model, `relay-1:${A.slice(0, 4)}`, name);
    change(row);
    assert.equal(target.current(), false, name);
    assert.equal(target.model, null, name);
    assert.equal(await send(target), "unavailable", name);
    assert.equal(row.requests.length, 0, name);
  }
});

test("Codex recipient: a proved root without a sender is listed for discovery and never becomes a destination", async () => {
  const row = new CodexRow();
  row.callback = undefined;
  row.discovery = true;
  assert.equal(row.recipient.target(), undefined, "only a continuity lane is listed without a sender");
  row.lane.codexContinuity = true;
  const listing = minted(row.recipient.target());
  assert.deepEqual([listing.discoveryOnly, listing.available, listing.current()], [true, false, true]);
  assert.equal(listing.model, `relay-1:${A.slice(0, 4)}`);

  row.callback = row.sender(A);
  assert.equal(await send(listing), "unavailable", "a later sender does not promote the captured listing");
  assert.equal(row.requests.length, 0);
  assert.equal(minted(row.recipient.target()).discoveryOnly, undefined, "a fresh read is a real destination");

  row.callback = undefined;
  row.discovery = false;
  assert.equal(listing.current(), false, "the listing is withdrawn with its evidence");
  assert.equal(listing.model, null);
  assert.equal(row.recipient.target(), undefined);
  row.discovery = true;
  row.scope = scopeOf(A);
  assert.equal(listing.current(), false, "and with its exact scope");
});
