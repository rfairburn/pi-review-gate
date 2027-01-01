import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { inspect } from "node:util";

import type { NativeHookSourceHandlers } from "../src/session-host/broker";
import type { InstanceProcessPhase } from "../src/session-host/instance-process";
import {
  __test as instancesTest,
  InstanceManager,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstancePty,
  type NativeCliLaunchDescriptor,
  type NativeMcpLaneContext,
  type NativeStatusObserverContext,
} from "../src/session-host/instances";
import type { ClaudeConversationContinuationQuery } from "../src/session-host/native-claude-continuation";
import {
  CLAUDE_MCP_HANDOFF_MS,
  NativeClaudeContinuity,
  type ClaudeContinuityLane,
  type ClaudeContinuityRoute,
  type ClaudeContinuityScope,
  type ClaudePromotionStep,
  type ClaudeWitnessEvent,
} from "../src/session-host/native-claude-continuity";
import {
  CLAUDE_INBOX_SOCKET_ENV,
  CLAUDE_INBOX_TOKEN_ENV,
  selectClaudeInboxAnnouncement,
} from "../src/session-host/native-claude-inbox-announcement";
import type { NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import {
  NativeProviderLaunchOwner,
  type NativeProviderLaunchRow,
  type NativeProviderLaunchRun,
} from "../src/session-host/native-provider-launch";
import { selectWindowsClaudeDaemonInboxAnnouncement } from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/**
 * Owner tests for one Claude lane's continuity: which provider id speaks for the logical
 * owner, and whether a successor is undecided. The owner cases use a fake lane, clock,
 * and transcript reads, and name the platform explicitly, so both policies run on every
 * host. The manager cases drive the same decisions through the real `InstanceManager`
 * with synthetic PTYs and the synthetic Windows transcript reader. No provider runs.
 */

const A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const B = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
const C = "3b2a1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d";
const D = "aabbccdd-1122-4334-8556-77889900aabb";
const OWNER = "55555555-5555-4555-8555-555555555555";
const PIN = Object.freeze({ volumeSerial: "1234", fileId: "0123456789abcdef0123456789abcdef", creationTime: "133000000000000000" });
const TOKEN = "k".repeat(43);
const START = 1_000_000;

const hook = (fields: Partial<NativeHookEvent>): NativeHookEvent => ({ backend: "claude", ...fields }) as NativeHookEvent;
const turn = async (): Promise<void> => { await new Promise<void>((resolve) => setImmediate(resolve)); };

let workspace = "";
before(() => { workspace = realpathSync(mkdtempSync(join(tmpdir(), "own-cont-"))); });
after(() => rmSync(workspace, { recursive: true, force: true }));
const pathOf = (session: string): string => join(workspace, `${session}.jsonl`);

interface FakeScope extends ClaudeContinuityScope {
  ended: boolean;
  readonly controller: AbortController;
}

/** A question the owner asked that waits for the test's answer. */
class Held<Query, Answer> {
  readonly asked: Query[] = [];
  readonly #waiting: ((answer: Answer) => void)[] = [];
  ask = (query: Query): Promise<Answer> => {
    this.asked.push(query);
    return new Promise((resolve) => { this.#waiting.push(resolve); });
  };
  async answer(answer: Answer): Promise<void> {
    const next = this.#waiting.shift();
    assert.ok(next, "the owner is waiting for this answer");
    next(answer);
    await turn();
  }
}

/** The manager's side of the contract, reduced to what it must answer, with an ordered log of calls. */
class Lane implements ClaudeContinuityLane {
  readonly log: string[] = [];
  readonly witness: ClaudeWitnessEvent[] = [];
  readonly reads = new Held<ClaudeConversationContinuationQuery, boolean>();
  readonly proofs = new Held<{ readonly transcriptPath: string; readonly fromSessionId: string }, typeof PIN | undefined>();
  readonly owner: NativeClaudeContinuity;
  now = START;
  isRevoked = false;
  fences = true;
  owned = true;
  live = false;
  row: string | undefined;
  hosted: ClaudeContinuityRoute | undefined;
  open: FakeScope | undefined;
  /** Whether the observer accepts a root start as the row's conversation. */
  accepts = true;
  onPromote: ((step: ClaudePromotionStep) => void) | undefined;

  constructor(platform: NodeJS.Platform) {
    if (platform === "win32") this.hosted = route();
    this.owner = new NativeClaudeContinuity({
      workspace, lane: this, platform, now: () => this.now,
      witnessIo: () => ({ prove: this.proofs.ask, read: this.reads.ask }),
      onWitness: (event) => { this.witness.push(event); },
      posixIo: { stat: async () => ({ isFile: () => true, dev: 1n, ino: 2n }), read: this.reads.ask },
    });
  }

  revoked(): boolean { return this.isRevoked; }
  current(): boolean { return this.fences; }
  runOwned(): boolean { return this.owned; }
  identity(): { conversationId?: string; live: boolean } { return { conversationId: this.row, live: this.live }; }
  route(): ClaudeContinuityRoute | undefined { return this.hosted; }
  scope(): FakeScope | undefined { return this.open; }
  retireCalls(): void { this.#note("retire"); }
  endScope(clearedProviderId?: string): void {
    if (this.open === undefined || this.open.ended) return;
    this.open.ended = true;
    this.#note(clearedProviderId === undefined ? "end" : `end cleared=${clearedProviderId}`);
    this.open.controller.abort();
  }
  openScope(conversationId: string): void {
    this.#note(`open ${conversationId}`);
    this.open = { conversationId, ended: false, controller: new AbortController() };
  }
  promote(step: ClaudePromotionStep): void {
    this.#note(step.kind === "hook" ? `hook ${step.event.hook_event_name}` : step.kind);
    this.onPromote?.(step);
    if (step.kind === "hook") this.deliver(step.event);
  }
  routeSaved(): void { this.#note("saved"); }

  /** Each call with the provider and end the host would read at that moment. */
  #note(what: string): void {
    this.log.push(`${what} | ${this.owner.providerId ?? "-"}${this.owner.ended ? " ended" : ""}`);
  }
  takeLog(): string[] { return this.log.splice(0); }

  /** One authenticated hook, in the manager's own order around the observer. */
  deliver(event: NativeHookEvent, options: { tool?: boolean; during?: () => void } = {}): string {
    const verdict = this.owner.screen(event);
    if (verdict !== "admit") return verdict;
    const dispatch = this.owner.beginDispatch(event);
    options.during?.();
    if (event.hook_event_name === "SessionStart" && event.agent_id === undefined && this.accepts) this.accept(event.session_id!);
    this.owner.endDispatch(dispatch);
    this.owner.observed(event, dispatch, options.tool === true);
    return verdict;
  }
  accept(session: string): void {
    this.row = session;
    this.live = true;
    if (!this.isRevoked) this.owner.accept(session);
    this.owner.dispatchAccepted(session);
  }
  lose(): void { this.live = false; this.owner.identityLost(); }
  start(session: string, source: string, fields: Partial<NativeHookEvent> = {}): string {
    return this.deliver(hook({ hook_event_name: "SessionStart", session_id: session, source, cwd: workspace,
      transcript_path: pathOf(session), ...fields }));
  }
  end(session: string, reason: string, fields: Partial<NativeHookEvent> = {}): string {
    return this.deliver(hook({ hook_event_name: "SessionEnd", session_id: session, reason, ...fields }));
  }
  pre(session: string, toolUseId: string, tool = false): string {
    return this.deliver(hook({ hook_event_name: "PreToolUse", session_id: session, tool_use_id: toolUseId }), { tool });
  }
}

/** A hosted route whose publications the test reads back. */
function route(extra: Partial<ClaudeContinuityRoute> = {}): ClaudeContinuityRoute & { readonly published: unknown[][] } {
  const published: unknown[][] = [];
  return {
    conversationId: A, windowsManaged: true, published,
    publish: async (...args) => { published.push(args); return true; }, ...extra,
  };
}

/** Advance the owner's timers, its elapsed-time clock, and the lane's clock together. */
function useClock(t: TestContext, lane: Lane): (ms: number) => Promise<void> {
  let elapsed = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => elapsed);
  return async (ms) => {
    elapsed += ms;
    lane.now += ms;
    t.mock.timers.tick(ms);
    await turn();
  };
}

/** A POSIX lane with A current and its transcript pinned. */
async function posixLane(): Promise<Lane> {
  const lane = new Lane("linux");
  assert.equal(lane.start(A, "startup"), "admit");
  await turn();
  lane.takeLog();
  return lane;
}

/** A managed Windows lane with A current, pinned unless `pin` is false. */
async function windowsLane(pin = true): Promise<Lane> {
  const lane = new Lane("win32");
  assert.equal(lane.start(A, "startup"), "admit");
  await lane.proofs.answer(pin ? PIN : undefined);
  assert.deepEqual(lane.witness, pin ? ["capture-started", "pinned"] : ["capture-started"]);
  lane.takeLog();
  return lane;
}

const inbox = (session: string) => {
  const candidate = selectClaudeInboxAnnouncement("claude", { hook_event_name: "SessionStart", session_id: session },
    { [CLAUDE_INBOX_SOCKET_ENV]: "/tmp/own-cont.sock", [CLAUDE_INBOX_TOKEN_ENV]: TOKEN }, "linux");
  assert.ok(candidate);
  return { kind: "inbox" as const, candidate };
};
const windowsInbox = (session: string) => {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", { hook_event_name: "SessionStart", session_id: session },
    { [CLAUDE_INBOX_SOCKET_ENV]: "\\\\.\\pipe\\LOCAL\\own-cont", [CLAUDE_INBOX_TOKEN_ENV]: TOKEN }, "win32");
  assert.ok(candidate);
  return { kind: "windows-inbox" as const, candidate };
};

/* ------------------------------------------------------------- continuations */

test("continuity: a proved fork keeps the scope and replays start, inboxes, held hooks, then settles", async (t) => {
  const armedAt = START - 100;
  const clock = t.mock.method(Date, "now", () => armedAt, { times: 1 });
  const lane = await posixLane();
  clock.mock.restore();
  const scope = lane.open!;
  const steps: ClaudePromotionStep[] = [];
  lane.onPromote = (step) => { steps.push(step); };
  assert.equal(lane.start(B, "fork"), "refuse", "the observer never sees an unproved successor");
  assert.equal(lane.owner.undecided, true);
  assert.equal(lane.owner.addresses(A), true, "an undecided fork does not move the address");
  const first = { inbox: inbox(B), windowsInbox: windowsInbox(B) };
  for (const held of [first.windowsInbox, first.inbox, inbox(B), windowsInbox(B)]) {
    assert.equal(lane.owner.holdInbox(B, held), true);
  }
  assert.equal(lane.owner.holdInbox(C, inbox(C)), false, "only a pending fork's candidate is held");
  assert.equal(lane.pre(B, "T1"), "refuse");
  let decided = false;
  const decision = lane.owner.decisionFor("T1")?.then(() => { decided = true; });
  assert.ok(decision, "a call for the held hook has a decision to wait for");
  assert.equal(lane.owner.decisionFor("T2"), undefined);
  await turn();
  assert.equal(decided, false);

  assert.deepEqual(lane.reads.asked[0], {
    transcriptPath: pathOf(A), fromSessionId: A, toSessionId: B, notBeforeMs: armedAt,
    expectIdentity: { dev: 1n, ino: 2n },
  }, "only the predecessor's own pinned transcript is read");
  await lane.reads.answer(true);
  await decision;
  assert.deepEqual(lane.takeLog(), [
    `hook SessionStart | ${A}`, `retire | ${A}`, `inbox | ${B}`, `windows-inbox | ${B}`, `hook PreToolUse | ${B}`, `settled | ${B}`,
  ]);
  // The candidates are opaque, so only their identity tells them apart.
  assert.equal(steps[1], first.inbox, "the first announcement is the one offered");
  assert.equal(steps[2], first.windowsInbox, "the first Windows announcement is the one offered");
  assert.equal(lane.open, scope, "in-flight work keeps its scope object");
  assert.deepEqual([scope.ended, scope.controller.signal.aborted, scope.conversationId], [false, false, A]);
  assert.deepEqual([lane.owner.providerId, lane.owner.undecided, lane.owner.addresses(B), lane.owner.addresses(A)], [B, false, true, false]);
  assert.equal(lane.owner.decisionFor("T1"), undefined);

  // A later replacement by the same UUID resumes the logical owner it continued.
  assert.equal(lane.start(C, "clear"), "admit");
  assert.equal(lane.start(B, "resume"), "admit");
  assert.equal(lane.open?.conversationId, A);
});

test("continuity: an unproved fork is dropped after the handoff window and replays nothing", async (t) => {
  const lane = await posixLane();
  const advance = useClock(t, lane);
  lane.start(B, "fork");
  lane.pre(B, "T1");
  const decision = lane.owner.decisionFor("T1");
  for (let elapsed = 0; lane.owner.undecided; elapsed += 250) {
    assert.ok(elapsed <= CLAUDE_MCP_HANDOFF_MS, "the fork outlived its window");
    await lane.reads.answer(false);
    await advance(250);
  }
  await decision;
  assert.ok(lane.reads.asked.length > 10, "the proof was retried until the window closed");
  assert.deepEqual(lane.takeLog(), []);
  assert.deepEqual([lane.owner.providerId, lane.owner.addresses(A), lane.open?.ended], [A, true, false]);
});

test("continuity: a proof that answers after its scope, run, or transcript changed promotes nothing", async () => {
  for (const [what, change] of [
    ["the run lost its fences", (lane: Lane) => { lane.fences = false; }],
    ["a /clear replaced the owner", (lane: Lane) => { lane.end(A, "clear"); lane.start(C, "clear"); }],
    ["the transcript was bound again", (lane: Lane) => { lane.start(A, "resume"); }],
  ] as const) {
    const lane = await posixLane();
    lane.start(B, "fork");
    change(lane);
    lane.takeLog();
    await lane.reads.answer(true);
    assert.deepEqual(lane.takeLog().filter((entry) => entry.startsWith("hook")), [], what);
    assert.notEqual(lane.owner.providerId, B, what);
    assert.equal(lane.owner.undecided, false, what);
  }
});

test("continuity: ending the scope between reads aborts the follow at once", async (t) => {
  const lane = await posixLane();
  useClock(t, lane);
  lane.start(B, "fork");
  await lane.reads.answer(false);
  assert.equal(lane.owner.undecided, true, "the follow waits for its retry");
  lane.end(A, "logout");
  await turn();
  assert.equal(lane.owner.undecided, false);
  assert.equal(lane.reads.asked.length, 1);
});

test("continuity: a proved start the observer does not accept, or a failing host, hands nothing over", async () => {
  for (const fail of [false, true]) {
    const lane = await posixLane();
    lane.start(B, "fork");
    const replay = (): string => lane.start(B, "fork");
    lane.owner.holdInbox(B, inbox(B));
    lane.pre(B, "T1");
    lane.accepts = false;
    if (fail) lane.onPromote = () => { throw new Error("synthetic host failure"); };
    await lane.reads.answer(true);
    assert.deepEqual(lane.takeLog(), [`hook SessionStart | ${A}`]);
    assert.deepEqual([lane.owner.providerId, lane.owner.undecided], [A, false]);
    assert.equal(replay(), "refuse", "the finished promotion admits no later start");
  }
});

test("continuity: at most four forks and thirty-two hooks per fork are held", async () => {
  const lane = await posixLane();
  const forks = Array.from({ length: 5 }, () => randomUUID());
  for (const fork of [forks[0]!, ...forks]) lane.start(fork, "fork");
  assert.deepEqual(lane.reads.asked.map((query) => query.toSessionId), forks.slice(0, 4), "a repeat and a fifth fork start no read");
  for (let index = 0; index < 33; index += 1) lane.pre(forks[0]!, `T${index}`);
  lane.pre(forks[4]!, "T-fifth");
  assert.ok(lane.owner.decisionFor("T31"));
  assert.equal(lane.owner.decisionFor("T32"), undefined, "a hook beyond the bound is not waited for");
  assert.equal(lane.owner.decisionFor("T-fifth"), undefined);
  for (let index = 0; index < 4; index += 1) { lane.fences = false; await lane.reads.answer(true); }
  assert.equal(lane.owner.undecided, false);
});

test("continuity: a fork with a stale or future relay stamp is not followed", async () => {
  const lane = await posixLane();
  lane.start(A, "resume", { relayStartedAtMs: START - 10 });
  for (const relayStartedAtMs of [START - 11, START + 1]) lane.start(B, "fork", { relayStartedAtMs });
  assert.equal(lane.reads.asked.length, 0);
  lane.start(B, "fork", { relayStartedAtMs: START - 10 });
  assert.equal(lane.reads.asked.length, 1);
  lane.fences = false;
  await lane.reads.answer(false);
});

/* ------------------------------------------------- ends and replacements */

test("continuity: a replacement retires, ends, and opens before the provider changes", async () => {
  const lane = await posixLane();
  lane.owner.rememberOwner(B, OWNER);
  assert.equal(lane.start(B, "resume"), "admit", "a resume whose end was lost still recovers");
  assert.deepEqual(lane.takeLog(), [`retire | ${A}`, `end | ${A}`, `open ${OWNER} | ${A}`]);
  assert.deepEqual([lane.owner.providerId, lane.open?.conversationId], [B, OWNER]);
  assert.equal(lane.start(C, "startup"), "refuse", "an unrelated start replaces nothing");
});

test("continuity: the host sees the end before its scope ends, and only a clear names the cleared id", async () => {
  for (const [reason, ended] of [
    ["clear", [`end cleared=${A} | ${A} ended`]], ["resume", [`end | ${A} ended`]], ["logout", [`end | ${A} ended`]],
    ["prompt_input_exit", [`end | ${A} ended`]], ["other", []],
  ] as const) {
    const lane = await posixLane();
    assert.equal(lane.end(A, reason), "admit");
    assert.deepEqual(lane.takeLog(), [`retire | ${A} ended`, ...ended], reason);
    assert.deepEqual([lane.owner.ended, lane.owner.addresses(A)], [true, false]);
    assert.equal(lane.pre(A, "T1"), "refuse", "a delayed hook cannot reopen the conversation");
    assert.equal(lane.owner.needsReconfirm(A, "startup", false), true);
    assert.equal(lane.start(A, "compact"), "refuse");
    assert.equal(lane.start(A, "resume"), "admit");
    assert.deepEqual([lane.owner.ended, lane.owner.addresses(A)], [false, true]);
  }
});

test("continuity: an end or clear start that began before the current activation is refused", async () => {
  const lane = await posixLane();
  lane.start(A, "resume", { relayStartedAtMs: START - 5 });
  lane.start(A, "compact", { relayStartedAtMs: START });
  assert.equal(lane.owner.startRelayAt, START - 5, "a compaction does not move the activation floor");
  assert.equal(lane.end(A, "clear", { relayStartedAtMs: START - 6 }), "refuse");
  assert.equal(lane.owner.ended, false);
  assert.equal(lane.end(A, "clear", { relayStartedAtMs: START - 3 }), "admit");
  assert.equal(lane.start(A, "clear", { relayStartedAtMs: START - 4 }), "refuse");
  assert.equal(lane.start(A, "clear", { relayStartedAtMs: START - 3 }), "admit");
});

test("continuity: only a fork tied to a recent resume end by its prompt is a branch", async () => {
  const ended = { prompt_id: "p1", relayStartedAtMs: START - 1_000 };
  for (const platform of ["linux", "win32"] as const) {
    for (const [what, end, start, admitted] of [
      ["the matching pair", ended, { prompt_id: "p1", relayStartedAtMs: START - 900 }, true],
      ["another prompt", ended, { prompt_id: "p2", relayStartedAtMs: START - 900 }, false],
      ["no prompt", { relayStartedAtMs: START - 1_000 }, { relayStartedAtMs: START - 900 }, false],
      ["a start before its end", ended, { prompt_id: "p1", relayStartedAtMs: START - 1_001 }, false],
      ["a start long after its end", { ...ended, relayStartedAtMs: START - 30_001 }, { prompt_id: "p1", relayStartedAtMs: START }, false],
      ["a future start", ended, { prompt_id: "p1", relayStartedAtMs: START + 1 }, false],
      ["no stamp", ended, { prompt_id: "p1" }, false],
    ] as const) {
      const lane = platform === "win32" ? await windowsLane() : await posixLane();
      lane.end(A, "resume", end);
      assert.equal(lane.start(B, "fork", start), admitted ? "admit" : "refuse", `${platform}: ${what}`);
      assert.equal(lane.owner.providerId, admitted ? B : A, `${platform}: ${what}`);
      if (admitted) assert.equal(lane.open?.conversationId, B, "a branch never inherits the owner");
      assert.equal(lane.reads.asked.length, 0);
    }
    const lane = platform === "win32" ? await windowsLane() : await posixLane();
    lane.owner.rememberOwner(B, OWNER);
    lane.end(A, "resume", ended);
    assert.equal(lane.start(B, "fork", { prompt_id: "p1", relayStartedAtMs: START - 900 }), "refuse", "a remembered id is no new conversation");
  }
});

test("continuity: a start is proved again only for the current id when something may have changed", async () => {
  const lane = await posixLane();
  for (const [session, source, changed, expected] of [
    [A, "compact", false, false], [A, "compact", true, true], [A, "resume", false, true], [A, "clear", false, true], [B, "resume", true, false],
  ] as const) assert.equal(lane.owner.needsReconfirm(session, source, changed), expected, `${source} ${changed}`);
});

test("continuity: a hook before the attached route's own conversation is dropped, not refused", () => {
  const lane = new Lane("linux");
  lane.hosted = route();
  assert.equal(lane.pre(B, "T1"), "drop");
  lane.isRevoked = true;
  assert.equal(lane.pre(B, "T1"), "drop");
  lane.isRevoked = false;
  assert.equal(lane.start(A, "resume"), "admit");
  assert.equal(lane.pre(B, "T1"), "refuse");
  lane.isRevoked = true;
  assert.equal(lane.pre(B, "T1"), "admit", "a revoked lane screens nothing");
});

/* ------------------------------------------------------- Windows witness */

test("continuity win32: a fork reads through the pinned witness, and a late answer proves nothing", async (t) => {
  const lane = await windowsLane();
  const advance = useClock(t, lane);
  lane.start(B, "fork");
  assert.deepEqual(lane.reads.asked[0]?.expectWindowsIdentity, PIN);
  assert.equal("expectIdentity" in lane.reads.asked[0]!, false);
  lane.now += CLAUDE_MCP_HANDOFF_MS + 1;
  await lane.reads.answer(true);
  assert.deepEqual([lane.owner.providerId, lane.owner.undecided], [A, false], "late on the lane's clock");
  lane.start(C, "fork");
  await advance(CLAUDE_MCP_HANDOFF_MS);
  await advance(1); // The last, empty retry wait.
  assert.deepEqual([lane.owner.providerId, lane.owner.undecided], [A, false], "a read that never answers ends with the window");
  lane.start(D, "fork");
  await lane.reads.answer(true); // C's abandoned read.
  await lane.reads.answer(true);
  assert.equal(lane.owner.providerId, D);
});

test("continuity win32: a fork needs the managed route and the exact live predecessor", async () => {
  const lane = await windowsLane();
  lane.hosted = route({ windowsManaged: undefined });
  lane.start(B, "fork");
  lane.hosted = route();
  lane.start(A, "fork");
  lane.start(A.toUpperCase(), "fork");
  lane.lose();
  lane.start(B, "fork");
  lane.accept(A);
  lane.end(A, "other");
  lane.start(B, "fork");
  assert.equal(lane.reads.asked.length, 0);
  lane.start(A, "resume");
  lane.start(B, "fork");
  assert.equal(lane.reads.asked.length, 1, "none of those refusals is remembered against the successor");
  lane.fences = false;
  await lane.reads.answer(false);
});

test("continuity win32: an identity loss, an end, or a rebound ends pending forks for good", async () => {
  for (const [what, interrupt] of [
    ["loss and recovery", (lane: Lane) => { lane.lose(); lane.accept(A); }],
    ["an ambiguous end and recovery", (lane: Lane) => { lane.end(A, "other"); lane.start(A, "resume"); }],
    ["a transcript rebound", (lane: Lane) => { lane.owner.transcriptRebound(A); }],
  ] as const) {
    const lane = await windowsLane();
    lane.start(B, "fork");
    lane.owner.transcriptRebound(B);
    assert.equal(lane.owner.undecided, true, "another session's rebound changes nothing");
    interrupt(lane);
    assert.equal(lane.owner.undecided, false, what);
    await lane.reads.answer(true);
    assert.equal(lane.owner.providerId, A, what);
  }
});

test("continuity win32: a fork, loss, or rebind during a capture keeps it from pinning", async () => {
  for (const [what, interrupt] of [
    ["fork", (lane: Lane) => { lane.pre(A, "T-queued", true); lane.start(B, "fork"); }],
    ["refused fork", (lane: Lane) => { lane.hosted = route({ windowsManaged: undefined }); lane.start(B, "fork"); }],
    ["loss", (lane: Lane) => { lane.lose(); lane.accept(A); }],
    ["rebind", (lane: Lane) => { lane.start(A, "resume", { transcript_path: join(workspace, "other.jsonl") }); }],
  ] as const) {
    const lane = new Lane("win32");
    lane.start(A, "startup");
    interrupt(lane);
    await lane.proofs.answer(PIN);
    assert.equal(lane.witness.includes("pinned"), false, what);
    if (what === "fork") {
      assert.equal(lane.proofs.asked.length, 1, "a retry queued before the fork never runs after it");
      assert.equal("expectWindowsIdentity" in lane.reads.asked[0]!, false);
      await lane.reads.answer(true);
      assert.equal(lane.owner.providerId, B, "the exact read alone decides an unpinned fork");
    }
  }
});

test("continuity win32: only an admitted root hook captures again, coalesced and at most four times", async () => {
  const lane = await windowsLane(false);
  lane.pre(A, "T0");
  lane.deliver(hook({ hook_event_name: "Stop", session_id: A }));
  assert.equal(lane.proofs.asked.length, 1, "a hook the observer did not admit asks for nothing");
  lane.pre(A, "T1", true);
  for (const key of ["T2", "T3"]) lane.pre(A, key, true);
  assert.equal(lane.proofs.asked.length, 2, "one proof at a time");
  await lane.proofs.answer(undefined);
  assert.equal(lane.proofs.asked.length, 3, "both later hooks became one retry");
  await lane.proofs.answer(undefined);
  lane.pre(A, "T4", true);
  await lane.proofs.answer(undefined);
  lane.pre(A, "T5", true);
  assert.equal(lane.proofs.asked.length, 4);
});

test("continuity win32: a same-path resume keeps the pin; another path in either case ends it", async () => {
  const same = await windowsLane();
  same.start(A, "resume");
  same.start(B, "fork");
  assert.deepEqual([same.proofs.asked.length, same.reads.asked[0]?.expectWindowsIdentity], [1, PIN]);
  same.fences = false;
  await same.reads.answer(false);

  for (const session of [A, A.toUpperCase()]) {
    const lane = await windowsLane();
    assert.equal(lane.start(session, "compact", { transcript_path: join(workspace, "other.jsonl") }), session === A ? "admit" : "refuse");
    const pinned = lane.proofs.asked.length;
    if (session === A) await lane.proofs.answer(undefined);
    else {
      lane.start(B, "fork");
      assert.equal(lane.reads.asked.length, 0, "no bound transcript, no proof");
      lane.start(A, "resume");
      await lane.proofs.answer(PIN);
      lane.start(B, "fork");
      lane.start(B.toUpperCase(), "fork");
      assert.equal(lane.reads.asked.length, 0, "a successor refused while unbound stays refused after a fresh pin");
    }
    assert.equal(pinned, session === A ? 2 : 1, "only the exact current id binds the new path");
  }
});

test("continuity win32: the set of unbound refusals never evicts and then refuses every fork", async () => {
  const lane = await windowsLane();
  lane.owner.transcriptRebound(A);
  for (let index = 0; index < 64; index += 1) lane.start(randomUUID(), "fork");
  lane.start(A, "resume");
  await lane.proofs.answer(PIN);
  lane.start(B, "fork");
  assert.equal(lane.reads.asked.length, 0);
});

test("continuity win32: the verdict belongs to one root dispatch, even nested or on a revoked lane", async () => {
  const start = hook({ hook_event_name: "SessionStart", session_id: A, source: "startup", cwd: workspace, transcript_path: pathOf(A) });
  const published = (lane: Lane): unknown => (lane.hosted as ReturnType<typeof route>).published.map((args) => args[1]);

  const silent = new Lane("win32");
  silent.accept(A); // Accepted outside any dispatch: no verdict.
  silent.accepts = false;
  silent.deliver(start);
  assert.deepEqual(published(silent), [undefined], "an unadmitted start binds no transcript");

  const other = new Lane("win32");
  other.accepts = false;
  other.deliver(start, { during: () => { other.accept(A); } });
  assert.deepEqual(published(other), [pathOf(A)], "the positive control binds its own transcript");
  const foreign = new Lane("win32");
  foreign.accept(A);
  foreign.accepts = false;
  foreign.deliver(start, { during: () => foreign.owner.dispatchAccepted(B) });
  assert.deepEqual(published(foreign), [undefined], "another conversation's verdict admits nothing");

  const nested = new Lane("win32");
  nested.deliver(start, { during: () => {
    nested.owner.accept(A);
    nested.deliver(hook({ hook_event_name: "PreToolUse", session_id: A, agent_id: "child" }), {
      during: () => nested.owner.dispatchAccepted(A),
    });
  } });
  assert.deepEqual(published(nested), [pathOf(A)], "the interrupted root dispatch is restored");

  const revoked = await windowsLane();
  revoked.owner.transcriptRebound(A);
  revoked.isRevoked = true;
  revoked.deliver(start);
  assert.deepEqual(published(revoked), [pathOf(A), pathOf(A)], "a revoked lane still records the observer's verdict");
});

/* ------------------------------------------------------- route publication */

test("continuity: the route carries only the current provider's inbox, and a late save is ignored", async () => {
  const lane = await posixLane();
  let save: (saved: boolean) => void = () => undefined;
  const published: unknown[][] = [];
  const publish: ClaudeContinuityRoute["publish"] = (...args) => {
    published.push(args);
    return new Promise((resolve) => { save = resolve; });
  };
  lane.hosted = route({ publish, windowsManaged: undefined });
  const announced = { sessionId: A, socketPath: "/tmp/own-cont.sock", hookToken: TOKEN };
  const endpoint = { socketPath: announced.socketPath, hookToken: TOKEN };
  lane.owner.publishRoute(announced, { sessionId: A, endpoint: "\\\\.\\pipe\\LOCAL\\x", hookToken: TOKEN });
  lane.owner.publishRoute({ ...announced, sessionId: B });
  assert.deepEqual(published, [[A, pathOf(A), endpoint, A], [A, pathOf(A), endpoint, A]], "only a managed route takes the Windows inbox");
  assert.equal(inspect(lane.owner, { depth: 9 }).includes(TOKEN), false);
  assert.equal(JSON.stringify(lane.owner).includes(TOKEN), false);
  save(true);
  await turn();
  assert.deepEqual(lane.takeLog(), [`saved | ${A}`]);

  lane.owner.publishRoute();
  lane.start(B, "resume");
  const [stale] = published.splice(0).slice(-1);
  assert.deepEqual(stale, [B, pathOf(B), undefined, B], "the previous provider's inbox is forgotten");
  lane.start(C, "resume");
  lane.takeLog();
  lane.owner.publishRoute();
  lane.accept(D);
  lane.takeLog();
  save(true);
  await turn();
  assert.deepEqual(lane.takeLog(), [], "a save for a provider that moved on is not reported");

  published.splice(0);
  lane.owned = false;
  lane.owner.publishRoute();
  lane.owned = true;
  lane.live = false;
  lane.owner.publishRoute();
  assert.deepEqual(published, []);
  const managed = { sessionId: D, endpoint: "\\\\.\\pipe\\LOCAL\\x", hookToken: TOKEN };
  lane.live = true;
  lane.hosted = route({ publish });
  lane.owner.publishRoute(undefined, managed);
  assert.deepEqual(published, [[D, undefined, undefined, D, managed]]);
});

/* ------------------------------------------------------- launch files */

test("launch files: an attached client's exit asks live whether a background job may outlive it", () => {
  const unexpected = (): never => assert.fail("release asks the manager nothing else");
  const launches = new NativeProviderLaunchOwner<NativeProviderLaunchRow, NativeProviderLaunchRun>({
    isStopping: unexpected, isDisposed: unexpected, isCurrentRow: unexpected, shutdownNotice: unexpected,
    refusesOpaqueDescriptor: unexpected, retireRun: unexpected, rootToolEvidence: unexpected,
    onBackendReady: unexpected, onBackendSettled: unexpected,
  }, undefined);
  let cleaned = 0;
  let asked = 0;
  let mayOutlive = true;
  let phase: InstanceProcessPhase = "live";
  const run = (): NativeProviderLaunchRun => ({
    reviewRequested: false, retired: true, abandoned: false, artifactsReleased: false,
    backgroundJobMayOutliveClient: () => { asked += 1; return mayOutlive; },
    lease: { root: null, cleanup: () => { cleaned += 1; return new Promise(() => undefined); } },
  });
  const row: NativeProviderLaunchRow = { id: "row", workspace: "", process: { phase: () => phase }, claudeAttachRouting: {} };
  const kept = run();
  launches.releaseSettled(row, kept);
  assert.deepEqual([asked, cleaned], [0, 0], "a live client keeps its files without the question");
  phase = "exited";
  launches.releaseSettled(row, kept);
  assert.deepEqual([asked, cleaned, kept.artifactsReleased], [1, 0, false]);
  mayOutlive = false;
  launches.releaseSettled(row, kept);
  assert.deepEqual([asked, cleaned, kept.artifactsReleased], [2, 1, true], "the next attempt reads a fresh answer");
  mayOutlive = true;
  launches.releaseSettled({ ...row, claudeAttachRouting: undefined }, run());
  assert.deepEqual([asked, cleaned], [2, 2], "an unrouted launch has no such job");
});

/* --------------------------------------------------------- through the manager */

const SERVER = `pi_review_gate_${"c3".repeat(16)}`;

interface ManagedRow {
  readonly manager: InstanceManager;
  readonly id: string;
  readonly contexts: NativeMcpLaneContext[];
  /** The continuation reads the lane started; the test answers each one. */
  readonly reads: Held<ClaudeConversationContinuationQuery, boolean>;
  readonly leaseCleanups: () => number;
  readonly provider: () => string | undefined;
  readonly start: (session: string, source: string) => void;
  readonly pre: (session: string, toolUseId: string) => void;
  readonly call: (toolUseId: string) => Promise<unknown>;
  readonly exit: () => void;
  hold: Promise<void> | undefined;
  now: number;
}

/** One Claude row on the managed Windows route, over the synthetic transcript reader. */
async function withManagedRow(body: (row: ManagedRow) => Promise<void>, attached = false): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "own-mgr-")));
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

  const reads = new Held<ClaudeConversationContinuationQuery, boolean>();
  const contexts: NativeMcpLaneContext[] = [];
  const exits: ((event: { exitCode: number }) => void)[] = [];
  let endpoint: NativeMcpToolEndpoint | undefined;
  let handlers: NativeHookSourceHandlers | undefined;
  let exited = false;
  let cleanups = 0;
  const attachmentEvents: string[] = [];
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
    pid: 970_001, cols: 80, rows: 24, onData: () => quiet,
    onExit: (listener) => { exits.push(listener); return quiet; },
    on: () => undefined, removeListener: () => undefined, write: () => undefined, resize: () => undefined,
    pause: () => undefined, resume: () => undefined, kill: exit,
  };
  const options: InstanceManagerOptions = {
    packageRoot, piExecutable, args: [], ptyFactory: () => pty, claudeAttachSlot: () => "exact-managed-slot",
    statusRegistrar: { register: (instanceId) => ({ bootstrap: bootstrap(instanceId), release: () => undefined }) },
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: join(root, "agent") },
    nativeCliLaunch: (backend, request) => ({
      file: "/synthetic/bin/claude", args: [], env: { PATH: "/synthetic/bin", HOME: home }, cwd: request.workspace,
      nativeMcp: {
        mcp: "prepared", backend, route: "claude-mcp-config-file", placement: "claude-tui", serverName: SERVER, args: [],
        lease: { root: "/synthetic/mcp", cleanup: async () => { cleanups += 1; return { removed: true }; } },
      },
      claudeAttachRouting: {
        launchId: "ab".repeat(16), conversationId: A, attached, windowsManaged: true,
        refresh: async (id: string) => { attachmentEvents.push(`refresh ${id}`); },
        publish: async () => true,
      },
    }) as unknown as NativeCliLaunchDescriptor,
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend, next) => {
        handlers = next;
        return { bootstrap: { ...bootstrap(instanceId), backend }, release: () => undefined };
      },
    },
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => ({
      acceptHook: (event: NativeHookEvent) => {
        if (event.hook_event_name === "SessionStart") {
          attachmentEvents.push(`${event.source} ${event.session_id}`);
          context.emitConversationIdentity?.(event.session_id!);
        }
        if (event.hook_event_name === "PreToolUse") context.emitRootToolRequest?.(event.session_id!, event.tool_use_id!, event.tool_name!);
      },
      acceptFailure: () => undefined,
      dispose: () => undefined,
    }),
    nativeMcpLane: {
      serverName: SERVER, claudeContinuity: true,
      registrar: {
        registerNativeMcpSource: (instanceId, backend, next) => {
          endpoint = next;
          const connection = {};
          return {
            bootstrap: { ...bootstrap(instanceId), type: "native_mcp_bootstrap", backend },
            release: () => undefined, liveConnection: () => connection,
          };
        },
      },
      delegate: {
        listTools: async () => [],
        callTool: async (context) => {
          contexts.push(context);
          await row.hold;
          return { content: [{ type: "text", text: context.conversationId }] };
        },
      },
    },
  };
  let row: ManagedRow;
  instancesTest.setClaudeContinuityPlatformForTests("win32");
  instancesTest.setClaudeWindowsWitnessIoForTests({ prove: async () => undefined, read: reads.ask });
  const manager = new InstanceManager(options);
  try {
    const id = await manager.create({
      workspace: space, backend: "claude",
      ...(attached ? { nativeResumeConversationId: A, claudeAttachLaunchId: "ab".repeat(16) } : {}),
    } as CreateInstanceOptions);
    const send = (fields: Partial<NativeHookEvent>): void => {
      assert.ok(handlers);
      handlers.onEvent(hook({ relayStartedAtMs: row.now, ...fields }));
    };
    row = {
      manager, id, contexts, reads, exit, hold: undefined, now: START,
      leaseCleanups: () => cleanups,
      provider: () => manager.readNativeConversationIdentity(id)?.conversationId,
      start: (session, source) => send({ hook_event_name: "SessionStart", session_id: session, source, cwd: space,
        transcript_path: join(root, `${session}.jsonl`) }),
      pre: (session, toolUseId) => send({ hook_event_name: "PreToolUse", session_id: session, tool_use_id: toolUseId,
        tool_name: `mcp__${SERVER}__Echo` }),
      call: async (toolUseId) => {
        assert.ok(endpoint);
        return endpoint.callTool({ name: "Echo", arguments: {}, toolUseId, signal: new AbortController().signal });
      },
    };
    instancesTest.setNativeMcpClearClockForTests(() => row.now);
    if (attached) {
      // Resume seeds the row identity. Only the observer and the monitor prove actual admission.
      assert.equal(manager.list()[0]?.lifecycle, "alive");
      assert.deepEqual(attachmentEvents, [`resume ${A}`, `refresh ${A}`]);
    } else {
      row.start(A, "startup");
    }
    assert.equal(row.provider(), A);
    await body(row);
  } finally {
    exit();
    await disposeInstanceManager(manager);
    instancesTest.setNativeMcpClearClockForTests(undefined);
    instancesTest.setClaudeWindowsWitnessIoForTests(undefined);
    instancesTest.setClaudeContinuityPlatformForTests(undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

test("manager continuity: a call for a held hook waits, then runs for the original owner in the same scope", async () => {
  await withManagedRow(async (row) => {
    let release: () => void = () => undefined;
    row.hold = new Promise((resolve) => { release = resolve; });
    row.pre(A, "T0");
    const inFlight = row.call("T0");
    await turn();
    row.start(B, "fork");
    row.pre(B, "T1");
    const waiting = row.call("T1");
    await turn();
    assert.deepEqual([row.provider(), row.contexts.length], [A, 1], "the successor's call has not reached the delegate");
    await row.reads.answer(true);
    await turn();
    assert.deepEqual([row.provider(), row.contexts.length], [B, 2]);
    const [before, continued] = row.contexts;
    assert.deepEqual([continued!.conversationId, continued!.run], [A, before!.run], "one logical owner and one run scope");
    assert.deepEqual([before!.signal.aborted, before!.isCurrent()], [false, true], "ordinary work outlives the provider's move");
    release();
    await Promise.all([inFlight, waiting]);
    row.pre(A, "T2");
    await assert.rejects(row.call("T2"), /native MCP lane/, "the predecessor no longer speaks for the owner");
  });
});

test("manager continuity: a held call is refused once its fork is dropped, and the predecessor keeps working", async () => {
  await withManagedRow(async (row) => {
    row.start(B, "fork");
    row.pre(B, "T1");
    const waiting = assert.rejects(row.call("T1"), /without its exact post-clear correlation/);
    await turn();
    row.now += CLAUDE_MCP_HANDOFF_MS + 1;
    await row.reads.answer(true);
    await waiting;
    assert.deepEqual([row.provider(), row.contexts.length], [A, 0]);
    row.pre(A, "T2");
    await row.call("T2");
    assert.equal(row.contexts[0]?.conversationId, A);
  });
});

test("manager continuity: a host that reads the row while its scope ends still sees the old conversation", async () => {
  await withManagedRow(async (row) => {
    row.hold = new Promise(() => undefined);
    row.pre(A, "T0");
    void row.call("T0").catch(() => undefined);
    await turn();
    const seen: unknown[] = [];
    row.contexts[0]!.signal.addEventListener("abort", () => {
      seen.push(row.provider() ?? "none", row.manager.list().length, row.contexts[0]!.isCurrent());
    });
    row.start(C, "resume");
    assert.deepEqual(seen, [A, 1, false]);
    assert.equal(row.provider(), C);
  });
});

test("manager continuity: a monitored daemon retains launch files after its client exits without a fork", async () => {
  await withManagedRow(async (row) => {
    row.exit();
    assert.equal(row.leaseCleanups(), 0);
  }, true);
});

for (const undecided of [true, false]) {
  test(`manager continuity: launch files ${undecided ? "stay while an exited client's fork is undecided" : "go with an exited client that has no fork"}`, async () => {
    await withManagedRow(async (row) => {
      if (undecided) row.start(B, "fork");
      row.exit();
      assert.equal(row.leaseCleanups(), undecided ? 0 : 1);
      if (undecided) await row.reads.answer(false);
    });
  });
}
