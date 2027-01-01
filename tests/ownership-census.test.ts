/**
 * Owner tests for the native Claude background census.
 *
 * Each test drives the census only through its own operations and judges what it then
 * states. Hooks are plain values, transcript positions are made up, and nothing here
 * reads a file, a clock, or a provider, so every case runs the same on every platform.
 * The last tests drive the acquisition controller with no transcript bound, and check
 * only what it decides at the seam: which hooks are this run's, and why a published
 * count became unknown.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  NativeClaudeAcquisitionController,
  type NativeClaudeAcquisitionSnapshot,
  type NativeClaudeCountWithdrawal,
} from "../src/session-host/native-claude-acquisition";
import type { NativeClaudeAgentLifetimeMark } from "../src/session-host/native-claude-agent-lifetime";
import {
  MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS,
  type NativeClaudeBackgroundKind,
} from "../src/session-host/native-claude-background";
import {
  NativeClaudeBackgroundCensus,
  statesBackgroundCensus,
} from "../src/session-host/native-claude-background-census";
import type { NativeHookEvent } from "../src/session-host/native-hook-protocol";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = { tasks: null, shells: null };

type Extra = Partial<NativeHookEvent>;

function hookEvent(name: NativeHookEvent["hook_event_name"], extra: Extra = {}): NativeHookEvent {
  return { backend: "claude", hook_event_name: name, session_id: SESSION, ...extra };
}

function at(offset: number, sourceToken = "file-1"): NativeClaudeAgentLifetimeMark {
  return { sourceToken, offset };
}

function members(...entries: readonly (readonly [string, NativeClaudeBackgroundKind])[]): Extra {
  return { background_members: entries.map(([id, kind]) => ({ id, kind })) };
}

function launched(id: string, kind: NativeClaudeBackgroundKind): Extra {
  return { background_started: { id, kind } };
}

/** The census plus short ways to hand it the evidence the controller would. */
function drive(census = new NativeClaudeBackgroundCensus()) {
  return {
    census,
    root: (name: NativeHookEvent["hook_event_name"], extra: Extra = {}, mark = at(0)) => census.observeRootHook({
      event: hookEvent(name, extra), ownsSession: true, refusedSnapshot: false, readMark: () => mark,
    }),
    child: (
      agentId: string,
      name: NativeHookEvent["hook_event_name"],
      extra: Extra = {},
      mark: NativeClaudeAgentLifetimeMark | null = at(0),
    ) => census.observeChildHook({
      owned: true, event: hookEvent(name, { agent_id: agentId, ...extra }), agentId,
      requestId: extra.tool_use_id ?? null, mark,
    }),
  };
}

function owned() {
  const run = drive();
  run.census.startOwnedRun();
  return run;
}

// --- baselines -------------------------------------------------------------

test("census: only a run this host started counts from its first launch", () => {
  const mine = owned();
  assert.deepEqual(mine.census.counts(), { tasks: 0, shells: 0 });
  mine.root("PostToolUse", launched("s1", "shell"));
  assert.deepEqual(mine.census.counts(), { tasks: 0, shells: 1 }, "the seeded set stays exact through an edge");

  const joined = drive();
  joined.root("PostToolUse", launched("s1", "shell"));
  assert.deepEqual(joined.census.counts(), UNKNOWN, "work may have started before this run was seen");
  joined.root("Stop", members(["s1", "shell"], ["t1", "task"]));
  assert.deepEqual(joined.census.counts(), { tasks: 1, shells: 1 }, "a complete list states the whole set");
});

test("census: a corroborated empty conversation is a total, which the first launch contradicts", () => {
  const { census, root } = drive();
  census.stateCorroboratedEmpty();
  assert.deepEqual(census.counts(), { tasks: 0, shells: 0 });
  root("PostToolUse", launched("s1", "shell"));
  assert.deepEqual(census.counts(), { tasks: 0, shells: null }, "no set was seeded, so the shell count is unknown");
});

test("census: the owner's baseline is restated only over a set still known to be empty", () => {
  const joined = drive();
  joined.census.restateOwnedBaseline();
  assert.deepEqual(joined.census.counts(), UNKNOWN);

  const lost = owned();
  lost.census.noteUnidentifiedAgentStart();
  lost.census.restateOwnedBaseline();
  assert.deepEqual(lost.census.counts(), { tasks: null, shells: 0 }, "the lost category is not restored");
});

test("census: an agent start alone leaves the run unobserved; a list, an edge, or a total does not", () => {
  const agentOnly = drive();
  assert.equal(agentOnly.census.isUnobserved(), true);
  agentOnly.child("a1", "SubagentStart");
  agentOnly.census.noteLaneLoss("invalidated");
  assert.equal(agentOnly.census.isUnobserved(), true, "the ledger ignores a gap until something binds it");

  const edge = drive();
  edge.root("PostToolUse", launched("s1", "shell"));
  assert.equal(edge.census.isUnobserved(), false);
  const total = drive();
  total.root("Stop", { background_counts: { tasks: 0, shells: 0 } });
  assert.equal(total.census.isUnobserved(), false);
  assert.equal(owned().census.isUnobserved(), false);
});

// --- complete lists --------------------------------------------------------

test("census: a list ends only work its own lane already knew about", () => {
  const { census, root, child } = owned();
  root("UserPromptSubmit");
  child("a1", "SubagentStart");
  child("a1", "PostToolUse", { tool_use_id: "r1", ...launched("s1", "shell") });
  root("Stop", members());
  assert.equal(census.counts().shells, 1, "the root's list was built before this launch was recorded");
  root("Stop", members());
  assert.equal(census.counts().shells, 0, "the root's previous hook came after the launch, so its list decides");
});

test("census: any hook of a lane moves that lane's clock, and a change of conversation keeps it", () => {
  for (const boundary of ["none", "rebound"] as const) {
    const { census, root } = owned();
    census.applyRecorded([{ id: "t1", offset: 10 }], "file-1", null);
    root("UserPromptSubmit");
    if (boundary === "rebound") census.crossConversation("rebound");
    assert.equal(census.counts().tasks, 1);
    root("Stop", members());
    assert.equal(census.counts().tasks, 0, `boundary ${boundary}: the list is newer than the prompt's hook`);
  }
});

test("census: a list from a lane never heard before adds work and states both counts, but ends nothing", () => {
  const { census, root, child } = drive();
  root("PostToolUse", launched("s1", "shell"));
  child("side", "SubagentStop", members(["t1", "task"]));
  assert.deepEqual(census.counts(), { tasks: 1, shells: 1 });
});

test("census: the transcript position is read once for a list and never for another root hook", () => {
  const census = new NativeClaudeBackgroundCensus();
  let reads = 0;
  const observe = (event: NativeHookEvent, refusedSnapshot = false): void => {
    census.observeRootHook({
      event, ownsSession: true, refusedSnapshot, readMark: () => { reads += 1; return null; },
    });
  };
  observe(hookEvent("UserPromptSubmit"));
  observe(hookEvent("PostToolUse", launched("s1", "shell")));
  observe(hookEvent("Stop", { background_counts: { tasks: 0, shells: 1 } }));
  observe(hookEvent("Stop", members()), true);
  assert.equal(reads, 0);
  observe(hookEvent("Stop", members()));
  assert.equal(reads, 1);
});

// --- agents ----------------------------------------------------------------

test("census: an agent in the list and alive is one task, and stays one while it waits for its own work", () => {
  const { census, root, child } = owned();
  child("a1", "SubagentStart");
  root("Stop", members(["a1", "task"]));
  assert.deepEqual(census.counts(), { tasks: 1, shells: 0 });
  child("a1", "PostToolUse", { tool_use_id: "r1", ...launched("s1", "shell") });
  child("a1", "SubagentStop", members(["s1", "shell"]));
  root("Stop", members(["s1", "shell"]));
  assert.deepEqual(census.counts(), { tasks: 1, shells: 1 }, "no list names a waiting agent, and it still counts");
});

test("census: an agent ends on its own turn end and completion together, and the end is handed back once", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(100));
  child("a1", "SubagentStop", members(), at(200));
  assert.deepEqual(census.settle("a1", at(50), "finished").endedAgentIds, [],
    "a completion written before this turn began belongs to an earlier one");
  assert.equal(census.counts().tasks, 1);
  assert.deepEqual(census.settle("a1", at(300), "finished"), { changed: true, endedAgentIds: ["a1"] });
  assert.equal(census.counts().tasks, 0);
  assert.deepEqual(census.settle("a1", at(300), "finished"), { changed: false, endedAgentIds: [] });
  assert.equal(census.knowsAgent("a1"), true, "an ended agent is still one this run saw start");
});

test("census: a hole seen in an agent's questions keeps an earlier completion from ending it", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(100));
  child("a1", "SubagentStop", members(), at(200));
  census.reopenAgentWindow("a1", at(400));
  assert.deepEqual(census.settle("a1", at(300), "finished").endedAgentIds, []);
  assert.equal(census.counts().tasks, 1);
});

test("census: TaskStop alone does not prove that an agent ended", () => {
  const { census, root, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "PostToolUse", { tool_use_id: "r1", ...launched("s1", "shell") }, at(10));
  assert.deepEqual(root("PostToolUse", { background_stopped: "s1" }), []);
  assert.deepEqual(census.counts(), { tasks: 1, shells: 0 });
  assert.deepEqual(root("PostToolUse", { background_stopped: "a1" }), []);
  assert.equal(census.counts().tasks, 1, "an agent's end comes from its own evidence");
  assert.deepEqual(census.settle("a1", at(40), "stopped").endedAgentIds, ["a1"], "its stop record needs no turn end");
});

test("census: stopping the last shell releases its already failed agent", () => {
  const { census, root, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "PostToolUse", { tool_use_id: "r1", ...launched("s1", "shell") }, at(10));
  assert.deepEqual(census.settle("a1", at(30), "failed").endedAgentIds, []);
  assert.deepEqual(census.counts(), { tasks: 1, shells: 1 });
  assert.deepEqual(root("PostToolUse", { background_stopped: "s1" }, at(40)), ["a1"]);
  assert.deepEqual(census.counts(), { tasks: 0, shells: 0 });
});

test("census: a stop another conversation reports ends nothing here", () => {
  const { census, root } = owned();
  root("PostToolUse", launched("s1", "shell"));
  const event = hookEvent("PostToolUse", { background_stopped: "s1" });
  census.observeRootHook({ event, ownsSession: false, refusedSnapshot: false, readMark: () => null });
  assert.equal(census.counts().shells, 1);
  census.observeRootHook({ event, ownsSession: true, refusedSnapshot: false, readMark: () => null });
  assert.equal(census.counts().shells, 0);
});

test("census: one agent's lost evidence leaves every other agent able to end", () => {
  const { census, child } = owned();
  for (const id of ["a1", "a2"]) child(id, "SubagentStart", {}, at(0));
  // Each list still names both, so neither turn end settles the other agent.
  for (const id of ["a1", "a2"]) child(id, "SubagentStop", members(["a1", "task"], ["a2", "task"]), at(10));
  census.noteAgentGap("a1");
  assert.deepEqual(census.settle("a1", at(20), "finished").endedAgentIds, []);
  assert.deepEqual(census.settle("a2", at(20), "finished").endedAgentIds, ["a2"]);
  assert.equal(census.counts().tasks, 1, "a gap is not a death");
});

// --- totals ----------------------------------------------------------------

test("census: totals stand for tasks only while no agent is held, and fall one kind at a time", () => {
  const { census, root, child } = drive();
  root("Stop", { background_counts: { tasks: 2, shells: 1 } });
  assert.deepEqual(census.counts(), { tasks: 2, shells: 1 });
  child("a1", "SubagentStart");
  assert.deepEqual(census.counts(), { tasks: null, shells: 1 }, "nothing says whether 2 already includes the agent");
  root("PostToolUse", launched("s1", "shell"));
  assert.deepEqual(census.counts(), UNKNOWN);
});

test("census: an end of work this run never placed withdraws both totals, and its replay neither", () => {
  const { census, root } = drive();
  root("Stop", { background_counts: { tasks: 2, shells: 1 } });
  assert.equal(census.settle("never-seen", null, "finished").changed, true);
  assert.deepEqual(census.counts(), UNKNOWN);
  root("Stop", { background_counts: { tasks: 1, shells: 1 } });
  assert.equal(census.settle("never-seen", null, "finished").changed, false);
  assert.deepEqual(census.counts(), { tasks: 1, shells: 1 });
});

test("census: totals that disagree with the exact set, or work without an id, withdraw only their own kind", () => {
  const disagree = owned();
  disagree.root("PostToolUse", launched("s1", "shell"));
  disagree.root("Stop", { background_counts: { tasks: 0, shells: 3 } });
  assert.deepEqual(disagree.census.counts(), { tasks: 0, shells: 3 }, "the provider's own number replaces the set's");
  disagree.root("PostToolUse", launched("s2", "shell"));
  assert.deepEqual(disagree.census.counts(), { tasks: 0, shells: null });

  const unkeyed = owned();
  unkeyed.root("Stop", { background_counts: { tasks: 1, shells: 0 }, background_unidentified_kinds: ["task"] });
  assert.deepEqual(unkeyed.census.counts(), { tasks: null, shells: 0 });

  const unreadable = owned();
  unreadable.root("Stop", {
    background_counts: { tasks: 0, shells: 0 },
    background_unidentified_kinds: ["other"] as unknown as readonly NativeClaudeBackgroundKind[],
  });
  assert.deepEqual(unreadable.census.counts(), UNKNOWN, "a claim that names no kind reaches both");
});

test("census: a Stop states the background only through a readable list or readable totals", () => {
  const counts = (value: unknown): Extra => ({ background_counts: value as { tasks: number; shells: number } });
  assert.equal(statesBackgroundCensus(hookEvent("Stop", members())), true);
  assert.equal(statesBackgroundCensus(hookEvent("Stop", counts({ tasks: 0, shells: 0 }))), true);
  assert.equal(statesBackgroundCensus(hookEvent("Stop")), false);
  for (const bad of [null, { tasks: -1, shells: 0 }, { tasks: 0.5, shells: 0 }, { tasks: 0 }]) {
    assert.equal(statesBackgroundCensus(hookEvent("Stop", counts(bad))), false);
  }
});

// --- replay fence ----------------------------------------------------------

test("census: a replayed child result neither revives its work nor its agent", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  const launch = { tool_use_id: "r1", ...launched("s1", "shell") };
  assert.equal(census.isSettledRequest("r1"), false);
  child("a1", "PreToolUse", { tool_use_id: "r1" }, at(5));
  child("a1", "PostToolUse", launch, at(10));
  assert.equal(census.isSettledRequest("r1"), true);
  census.settle("s1", null, "finished");
  child("a1", "SubagentStop", members(), at(20));
  assert.deepEqual(census.settle("a1", at(30), "finished").endedAgentIds, ["a1"]);

  child("a1", "PostToolUse", launch, at(40));
  child("a1", "PreToolUse", { tool_use_id: "r1" }, at(40));
  assert.deepEqual(census.counts(), { tasks: 0, shells: 0 });
  child("a1", "PreToolUse", { tool_use_id: "r2" }, at(50));
  assert.equal(census.counts().tasks, 1, "a request never seen before is newer work");
});

test("census: a request settled elsewhere can no longer move its agent", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "SubagentStop", members(), at(10));
  census.settleRequest("r1");
  child("a1", "PreToolUse", { tool_use_id: "r1" }, at(100));
  assert.deepEqual(census.settle("a1", at(50), "finished").endedAgentIds, ["a1"]);
});

test("census: a repeated child request does not reopen a turn that already ended", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "PreToolUse", { tool_use_id: "r1" }, at(5));
  child("a1", "SubagentStop", members(), at(10));
  child("a1", "PreToolUse", { tool_use_id: "r1" }, at(100));
  assert.deepEqual(census.settle("a1", at(50), "finished").endedAgentIds, ["a1"]);
});

test("census: a result that lands after its turn end moves nothing when its request was seen", () => {
  for (const seen of [true, false]) {
    const { census, child } = owned();
    child("a1", "SubagentStart", {}, at(0));
    if (seen) child("a1", "PreToolUse", { tool_use_id: "r1" }, at(5));
    child("a1", "SubagentStop", members(), at(10));
    child("a1", "PostToolUse", { tool_use_id: "r1" }, at(100));
    assert.deepEqual(census.settle("a1", at(50), "finished").endedAgentIds, seen ? ["a1"] : [],
      seen ? "the result is as old as its request" : "an unseen request is a newer edge");
  }
});

test("census: two launches without a request id are told apart by the work they started", () => {
  const { census, child } = owned();
  child("a1", "PostToolUse", launched("s1", "shell"));
  child("a1", "PostToolUse", launched("s2", "shell"));
  child("a1", "PostToolUse", launched("s2", "shell"));
  assert.equal(census.counts().shells, 2);
});

test("census: a launch that arrives after its work ended gives the agent nothing to wait for", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  census.settle("s1", null, "finished");
  child("a1", "PostToolUse", { tool_use_id: "r1", ...launched("s1", "shell") }, at(10));
  assert.equal(census.counts().shells, 0);
  assert.deepEqual(census.settle("a1", at(30), "failed").endedAgentIds, ["a1"],
    "a failed agent ends on its own record once it owns nothing that could still run");
});

test("census: settled requests are forgotten oldest first, and only past the bound", () => {
  const { census } = drive();
  const bound = 4096;
  for (let index = 0; index < bound; index += 1) census.settleRequest(`r${index}`);
  assert.equal(census.isSettledRequest("r0"), true);
  census.settleRequest(`r${bound}`);
  assert.equal(census.isSettledRequest("r0"), false);
  assert.equal(census.isSettledRequest("r1"), true);
});

// --- recorded rows ---------------------------------------------------------

test("census: a newer list covers the starts recorded before it, but not the ends", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "SubagentStop", members(), at(10));
  const ended = census.applyRecorded([
    { id: "old", offset: 20 },
    { id: "a1", offset: 30, end: "finished" },
    { id: "new", offset: 100 },
  ], "file-1", 100);
  assert.deepEqual(ended, ["a1"]);
  assert.equal(census.counts().tasks, 1, "only the start at or after the list counts");
});

test("census: recorded rows apply in file order, so a start after its own end counts nothing", () => {
  const { census } = owned();
  census.applyRecorded([{ id: "t1", offset: 1 }, { id: "t1", offset: 2, end: "finished" }], "file-1", null);
  assert.equal(census.counts().tasks, 0);
  census.applyRecorded([{ id: "t1", offset: 3 }], "file-1", null);
  assert.equal(census.counts().tasks, 0);
});

test("census: a recorded end from another file cannot end an agent", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(0));
  child("a1", "SubagentStop", members(), at(10));
  assert.deepEqual(census.applyRecorded([{ id: "a1", offset: 50, end: "finished" }], "file-2", null), []);
  assert.deepEqual(census.applyRecorded([{ id: "a1", offset: 50, end: "finished" }], "file-1", null), ["a1"]);
});

// --- conversation changes --------------------------------------------------

test("census: a new conversation keeps running work, and only a process end drops it", () => {
  const start = () => {
    const run = owned();
    run.child("a1", "SubagentStart");
    run.root("PostToolUse", launched("s1", "shell"));
    run.census.beginStep();
    return run;
  };
  const rebound = start();
  rebound.census.crossConversation("rebound");
  assert.deepEqual(rebound.census.counts(), { tasks: 1, shells: 1 });
  assert.equal(rebound.census.takeWithdrawalReason(), "unattributed");

  const ended = start();
  ended.census.crossConversation("ended");
  assert.deepEqual(ended.census.counts(), UNKNOWN);
  assert.equal(ended.census.takeWithdrawalReason(), "conversation-changed");
  assert.equal(ended.census.knowsAgent("a1"), false);

  const idle = owned();
  idle.census.crossConversation("ended");
  assert.deepEqual(idle.census.counts(), { tasks: 0, shells: 0 }, "nothing was running, so nothing is uncertain");
  assert.equal(idle.census.takeWithdrawalReason(), "unattributed");
});

test("census: after a change of conversation, an end read from the new file settles a running agent", () => {
  const { census, child } = owned();
  child("a1", "SubagentStart", {}, at(100));
  child("a1", "SubagentStop", members(), at(200));
  assert.deepEqual(census.settle("a1", at(5, "file-2"), "finished").endedAgentIds, []);
  census.crossConversation("rebound");
  assert.deepEqual(census.settle("a1", at(5, "file-2"), "finished").endedAgentIds, ["a1"]);
});

test("census: last reported totals never cross into another conversation", () => {
  for (const boundary of ["rebound", "ended"] as const) {
    const { census, root } = drive();
    root("Stop", { background_counts: { tasks: 2, shells: 1 } });
    census.crossConversation(boundary);
    assert.deepEqual(census.counts(), UNKNOWN, boundary);
  }
});

// --- losses ----------------------------------------------------------------

test("census: a hook lane loss makes both counts unknown, keeps what runs, and the next list repairs it", () => {
  const { census, root, child } = owned();
  child("a1", "SubagentStart");
  census.noteLaneLoss("hook-delivery-refused");
  assert.deepEqual(census.counts(), UNKNOWN);
  assert.equal(census.holdsWork(), true);
  root("Stop", members(["a1", "task"]));
  assert.deepEqual(census.counts(), { tasks: 1, shells: 0 });
});

test("census: a transcript loss reaches only what it can hide", () => {
  const lose = (
    run: ReturnType<typeof drive>,
    options: { justListed?: boolean; agentsAffected?: boolean } = {},
  ) => {
    run.census.beginStep();
    run.census.noteTranscriptLoss("truncated", {
      countsBefore: run.census.counts(), justListed: false, agentsAffected: true, ...options,
    });
    return { counts: run.census.counts(), reason: run.census.takeWithdrawalReason() };
  };

  assert.deepEqual(lose(owned()), { counts: { tasks: 0, shells: 0 }, reason: "unattributed" }, "nothing was running");

  const agentOnly = owned();
  agentOnly.child("a1", "SubagentStart");
  assert.deepEqual(lose(agentOnly), { counts: { tasks: null, shells: 0 }, reason: "transcript-truncated" });
  assert.equal(lose(agentOnly).reason, "unattributed", "a second loss removed nothing");

  const shell = owned();
  shell.root("PostToolUse", launched("s1", "shell"));
  assert.deepEqual(lose(shell), { counts: UNKNOWN, reason: "transcript-truncated" });

  const listed = owned();
  listed.root("Stop", members(["s1", "shell"]));
  assert.deepEqual(lose(listed, { justListed: true }), { counts: { tasks: 0, shells: 1 }, reason: "unattributed" });
});

test("census: a file that was never read costs an agent nothing of its turn", () => {
  for (const agentsAffected of [false, true]) {
    const { census, child } = owned();
    child("a1", "SubagentStart", {}, at(0));
    child("a1", "SubagentStop", members(), at(10));
    census.noteTranscriptLoss("unavailable", { countsBefore: census.counts(), justListed: false, agentsAffected });
    assert.deepEqual(census.settle("a1", at(20), "finished").endedAgentIds, agentsAffected ? [] : ["a1"]);
  }
});

test("census: a replaced transcript keeps the set a list just stated, and no other", () => {
  for (const listStated of [true, false]) {
    const { census, root } = owned();
    root("Stop", members(["s1", "shell"]));
    census.beginStep();
    census.noteSourceReplaced(listStated);
    assert.deepEqual(census.counts(), listStated ? { tasks: 0, shells: 1 } : UNKNOWN);
    assert.equal(census.takeWithdrawalReason(), "transcript-replaced");
  }
});

// --- withdrawal reasons ----------------------------------------------------

test("census: the first ordinary reason in a step stands, a definite one replaces it, and taking it clears it", () => {
  const { census, root } = owned();
  census.beginStep();
  census.observeChildHook({ owned: false });
  root("Stop");
  assert.equal(census.takeWithdrawalReason(), "no-exact-census", "a hook that is nobody's still names the step");
  assert.equal(census.takeWithdrawalReason(), "unattributed");

  root("Stop");
  assert.equal(census.takeWithdrawalReason(), "snapshot-incomplete");
  root("PostToolUse");
  census.noteUnidentifiedAgentStart();
  assert.equal(census.takeWithdrawalReason(), "agent-uncertain");
  census.noteUnidentifiedAgentStart();
  census.beginStep();
  assert.equal(census.takeWithdrawalReason(), "unattributed", "a new step is not explained by the last one");
});

test("census: a launch beyond the bound names itself and withdraws only its own kind", () => {
  const { census, root } = owned();
  for (let index = 0; index < MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS; index += 1) {
    root("PostToolUse", launched(`s${index}`, "shell"));
  }
  assert.equal(census.takeWithdrawalReason(), "no-exact-census");
  root("PostToolUse", launched("one-more", "shell"));
  assert.deepEqual(census.counts(), { tasks: 0, shells: null });
  assert.equal(census.takeWithdrawalReason(), "launch-untracked");
});

test("census: a refused list withdraws everything and leaves no part of itself behind", () => {
  const { census, root } = owned();
  root("PostToolUse", launched("s1", "shell"));
  census.beginStep();
  census.observeRootHook({
    event: hookEvent("Stop", members(["t1", "task"])), ownsSession: true, refusedSnapshot: true, readMark: () => null,
  });
  assert.deepEqual(census.counts(), UNKNOWN);
  assert.equal(census.takeWithdrawalReason(), "snapshot-rejected");
  assert.equal(census.reviewReading([]).tasks, 0, "the refused list added no task");
});

test("census: recorded rows name a reason only when there are some, and a lone end names none", () => {
  const { census } = drive();
  census.applyRecorded([], "file-1", null);
  assert.equal(census.takeWithdrawalReason(), "unattributed");
  census.applyRecorded([{ id: "t1", offset: 1 }], "file-1", null);
  assert.equal(census.takeWithdrawalReason(), "no-exact-census");
  census.settle("t1", null, "finished");
  assert.equal(census.takeWithdrawalReason(), "unattributed");
});

// --- review readings -------------------------------------------------------

test("census: a review reads the request's list with what this run holds, minus what it saw end", () => {
  const { census, root, child } = owned();
  root("PostToolUse", launched("s1", "shell"));
  root("PostToolUse", launched("s2", "shell"));
  census.settle("s1", null, "finished");
  child("a1", "SubagentStart");
  const reading = census.reviewReading([{ id: "s1", kind: "shell" }, { id: "s2", kind: "shell" }, { id: "t1", kind: "task" }]);
  assert.equal(reading.tasks, 2, "the listed task and the agent no list names");
  assert.equal(reading.shells, 1);
  assert.match(reading.detail ?? "", /^1 agent\(s\) are waiting/);
});

test("census: work a list merely stopped naming still counts when a review names it again", () => {
  const { census, root } = owned();
  root("PostToolUse", launched("s1", "shell"));
  root("Stop", members());
  assert.equal(census.counts().shells, 0);
  assert.equal(census.reviewReading([{ id: "s1", kind: "shell" }]).shells, 1, "its end was never seen");
});

test("census: an empty review reading is idle only when nothing could have been missed", () => {
  const { census, root } = owned();
  assert.deepEqual([census.reviewReading([]).tasks, census.reviewReading([]).shells], [0, 0]);
  census.noteUnidentifiedAgentStart();
  const unproved = census.reviewReading([]);
  assert.deepEqual([unproved.tasks, unproved.shells], [null, 0]);
  assert.match(unproved.detail ?? "", /could not be confirmed/);
  assert.equal(census.reviewReading([{ id: "s1", kind: "shell" }]).tasks, 0, "known running work already answers");
  root("Stop", members());
  assert.equal(census.reviewReading([]).tasks, 0);
  assert.equal(drive().census.reviewReading([]).tasks, 0, "a run that never had a list has lost nothing");
});

test("census: a review revision moves for a start or a new conversation, never for an end or a re-read", () => {
  const { census, root } = owned();
  const revision = () => census.reviewReading([]).revision;
  const idle = revision();
  assert.equal(revision(), idle);
  root("PostToolUse", launched("s1", "shell"));
  const running = revision();
  assert.notEqual(running, idle);
  census.settle("s1", null, "finished");
  assert.equal(revision(), running);
  census.crossConversation("rebound");
  assert.notEqual(revision(), running);
  assert.notEqual(owned().census.reviewReading([]).revision, idle, "two runs never share a revision");
});

// --- retirement ------------------------------------------------------------

test("census: a retired run holds no work, agent, total, or request", () => {
  const { census, root, child } = owned();
  root("PostToolUse", launched("s1", "shell"));
  child("a1", "SubagentStart");
  census.settleRequest("r1");
  census.retire();
  assert.deepEqual(census.counts(), UNKNOWN);
  assert.equal(census.holdsWork(), false);
  assert.equal(census.knowsAgent("a1"), false);
  assert.equal(census.isSettledRequest("r1"), false);
  assert.equal(census.isUnobserved(), true);
});

// --- the controller's side of the seam -------------------------------------

function control() {
  const snapshots: NativeClaudeAcquisitionSnapshot[] = [];
  const withdrawals: NativeClaudeCountWithdrawal[] = [];
  const controller = new NativeClaudeAcquisitionController({
    rowId: "row-1",
    backend: "claude",
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    onCountsWithdrawn: (withdrawal) => withdrawals.push(withdrawal),
  });
  controller.observeOwnedStartup();
  controller.acceptHook(hookEvent("SessionStart", { source: "startup" }));
  controller.acceptHook(hookEvent("PostToolUse", { tool_name: "Bash", ...launched("s1", "shell") }));
  return {
    controller,
    withdrawals,
    counts: () => ({ tasks: snapshots.at(-1)?.activeTasks, shells: snapshots.at(-1)?.activeShells }),
  };
}

test("census: the controller hands over child work only from its own conversation", () => {
  const { controller, counts, withdrawals } = control();
  try {
    assert.deepEqual(counts(), { tasks: 0, shells: 1 }, "the owner's baseline survives the run's own start notice");
    const child = (extra: Extra) => controller.acceptHook(hookEvent("PostToolUse", {
      agent_id: "a1", tool_name: "Bash", ...extra,
    }));
    child({ session_id: OTHER_SESSION, ...launched("foreign", "shell") });
    assert.deepEqual(counts(), { tasks: 0, shells: 1 });
    child(launched("s2", "shell"));
    assert.deepEqual(counts(), { tasks: 0, shells: 2 });
    assert.deepEqual(withdrawals, []);
  } finally {
    controller.dispose();
  }
});

test("census: each loss the controller sees reaches the host once, with its own reason", () => {
  const losses: readonly (readonly [string, (controller: NativeClaudeAcquisitionController) => void])[] = [
    ["hook-delivery-refused", (controller) => controller.acceptFailure({ backend: "claude", reason: "delivery-refused" })],
    ["snapshot-rejected", (controller) => controller.acceptFailure({
      backend: "claude", reason: "background-snapshot-rejected",
      rejectedSnapshotBoundary: { hook_event_name: "Stop", session_id: SESSION },
    })],
    ["conversation-changed", (controller) => controller.acceptHook(hookEvent("SessionEnd", { reason: "other" }))],
    ["invalidated", (controller) => controller.invalidate()],
  ];
  for (const [reason, lose] of losses) {
    const { controller, counts, withdrawals } = control();
    try {
      lose(controller);
      assert.deepEqual(counts(), UNKNOWN, reason);
      assert.deepEqual(withdrawals, [{ tasks: true, shells: true, reason }]);
    } finally {
      controller.dispose();
    }
  }
});
