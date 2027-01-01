/**
 * The background census of ONE owned native Claude run: everything that decides what
 * this process is known to be running, and nothing else.
 *
 * It owns two state machines and the facts that join them. The
 * {@link NativeClaudeBackgroundLedger} holds the tasks and shells the provider's own
 * lists name; {@link NativeClaudeAgentLifetime} holds the agents that are alive,
 * including the ones no list names any more. Joining them needs four more facts, which
 * live here because no other component can decide them: the last totals a root `Stop`
 * stated without a list, how much was known when each lane's latest hook arrived, which
 * child requests were already consumed, and why a count was last withdrawn.
 *
 * It performs no IO and calls nobody. The acquisition controller decides whether a hook
 * or a transcript row belongs to this run, where it sits in the transcript, and when to
 * publish; it hands over only admitted evidence. An agent whose actual end an operation
 * establishes is returned to the caller, because the question census that end settles
 * belongs to the status reducer.
 */

import { isRecord } from "../record-guard";
import type {
  NativeClaudeAcquisitionGapReason,
  NativeClaudeCountWithdrawalReason,
} from "./native-claude-acquisition";
import {
  NativeClaudeAgentLifetime,
  type NativeClaudeAgentEnd,
  type NativeClaudeAgentLifetimeMark,
} from "./native-claude-agent-lifetime";
import {
  NativeClaudeBackgroundLedger,
  NATIVE_CLAUDE_BACKGROUND_KINDS,
  isNativeClaudeBackgroundKind,
  readNativeClaudeBackgroundLaunch,
  readNativeClaudeBackgroundMembers,
  type NativeClaudeBackgroundCoverage,
  type NativeClaudeBackgroundKind,
  type NativeClaudeBackgroundMember,
  type NativeClaudeBackgroundOutcome,
} from "./native-claude-background";
import type { NativeReviewBackgroundReading } from "./instances";
import type { NativeHookBackgroundCounts, NativeHookEvent } from "./native-hook-protocol";

/** A position in the bound transcript, or null when the transcript cannot be sized. */
type Mark = NativeClaudeAgentLifetimeMark | null;

/** One background start (no `end`) or end that a persisted transcript row records. */
export interface NativeClaudeBackgroundChange {
  readonly id: string;
  readonly end?: NativeClaudeAgentEnd;
}

/** A change with the byte offset of its row, which fences an agent's own end. */
export interface NativeClaudePositionedBackgroundChange extends NativeClaudeBackgroundChange {
  readonly offset: number;
}

/** One root hook of this run's own conversation. */
export interface NativeClaudeRootHookEvidence {
  readonly event: NativeHookEvent;
  /** True when the hook positively names this run's bound root session. */
  readonly ownsSession: boolean;
  /** True when this `Stop` carried a list that was refused whole. */
  readonly refusedSnapshot: boolean;
  /** The transcript position now. It costs a file stat, so only a list asks for it. */
  readonly readMark: () => Mark;
}

/**
 * One child hook. `owned` is the caller's verdict that it names a usable agent of this
 * run's bound conversation and transcript; anything else states no membership.
 */
export type NativeClaudeChildHookEvidence =
  | { readonly owned: false }
  | {
      readonly owned: true;
      readonly event: NativeHookEvent;
      readonly agentId: string;
      readonly requestId: string | null;
      readonly mark: Mark;
    };

/** What one recorded end changed. */
export interface NativeClaudeBackgroundSettlement {
  readonly changed: boolean;
  /** The agents whose actual end this established, in the order they ended. */
  readonly endedAgentIds: readonly string[];
}

/** What a loss of the transcript lane can hide. */
export interface NativeClaudeTranscriptLossScope {
  /** What this run stated before the lane was lost: a loss only explains a count it removed. */
  readonly countsBefore: NativeClaudeBackgroundCoverage;
  /** True when a complete list arrived with this very loss and already states the set. */
  readonly justListed: boolean;
  /** False when the file was never read, so it cannot have hidden an agent's end. */
  readonly agentsAffected: boolean;
}

const NO_ENDED_AGENTS: readonly string[] = Object.freeze([]);

/** The lane key of the root conversation; an agent's lane is its own id, which is never empty. */
const ROOT_LANE = "";

/** Bound on the agents whose latest hook is remembered. Forgetting one only makes its lists correct less. */
const MAX_LIST_LANES = 1024;

/**
 * Bound on the child tool-request identities remembered for replay suppression.
 * This is a memory bound on request ids, not on work: forgetting one costs that
 * request's deduplication and nothing else, and it never caps what may be alive.
 */
const MAX_SEEN_CHILD_REQUEST_KEYS = 4096;

/**
 * Private per-run scope tokens. One census observes exactly one owned run, so a
 * process-unique token is exactly that run's scope: it is never a provider field and
 * never derived from a native session id, which lets the host's launch-time baseline
 * stand before the provider ever names a conversation.
 */
let scopeSequence = 0;

export class NativeClaudeBackgroundCensus {
  readonly #scope = `native-claude-run-${++scopeSequence}`;
  /** The tasks and shells the provider's lists and launch edges name. */
  readonly #ledger = new NativeClaudeBackgroundLedger();
  /**
   * Which agent identities are alive, including the ones no in-flight list names any
   * more. It is unioned DISTINCT with the ledger's task members in {@link counts}, so
   * one agent is one task whether or not the provider currently lists it, and a shell
   * the agent launched stays a shell and is never counted twice.
   */
  readonly #agents = new NativeClaudeAgentLifetime();
  /**
   * Last reported root `Stop` totals, which carry no member identities. They publish
   * only while the ledger has no exact set, and any membership edge clears them. Null
   * is unknown, never zero. They are stated category by category: a count the observer
   * cannot attribute to a member cannot be defended against the next edge of that kind,
   * while the other category keeps its number.
   */
  #lastTotals: NativeClaudeBackgroundCoverage | null = null;
  /**
   * For the root and each agent: how far both clocks had moved when that lane's latest
   * hook arrived. A list the same lane sends next was built after it, so the list knows
   * about everything recorded up to here. They survive a change of conversation.
   */
  readonly #lanes = new Map<string, { readonly work: number; readonly agents: number }>();
  /**
   * Child-scoped tool edges already consumed, keyed by agent, hook event, and the
   * provider's own per-request id. Replay suppression only: it decides nothing about
   * whether an agent is alive.
   */
  readonly #seenChildRequests = new Set<string>();
  /**
   * Child requests whose definitive close was consumed. A request is issued once and
   * answered once, so no later edge naming it is ever newer work.
   */
  readonly #settledChildRequests = new Set<string>();
  /** Why this step withdrew coverage, until a publication takes it. */
  #withdrawal: NativeClaudeCountWithdrawalReason | null = null;
  /** Counts conversation boundaries, which drop what this run was tracking. */
  #scopeRevision = 0;

  // --- lifecycle -----------------------------------------------------------

  /** A new hook is being judged: no earlier step explains what it withdraws. */
  beginStep(): void {
    this.#withdrawal = null;
  }

  /**
   * State the known-empty census of a process this host just started. This is the ONE
   * place the ledger's empty set is minted, on this run's own scope token, so a later
   * provider `SessionStart` can neither reset it nor have it re-minted over live work.
   */
  startOwnedRun(): void {
    this.#ledger.initializeFreshOwnedRun(this.#scope);
    this.#lastTotals = { tasks: 0, shells: 0 };
  }

  /**
   * Carry the owner's empty baseline across the run's own start notice, but only while
   * the ledger STILL states that exact empty census. A category already lost to an
   * untracked launch is not restored by a vouch minted on work it never saw.
   */
  restateOwnedBaseline(): void {
    const coverage = this.#ledger.coverage();
    if (coverage.tasks === 0 && coverage.shells === 0) this.#lastTotals = { tasks: 0, shells: 0 };
  }

  /**
   * A brand-new conversation's own transcript shows no work. That is a totals-level
   * claim, never a minted census: a run observed from outside keeps these zeros only
   * until its first membership edge or complete list.
   */
  stateCorroboratedEmpty(): void {
    this.#lastTotals = { tasks: 0, shells: 0 };
  }

  /**
   * The root conversation changed. Background work belongs to the process, which
   * `/clear` and `/resume` leave running, so a `rebound` conversation keeps the whole
   * set and the next complete list corrects it. Only an `ended` one, where the process
   * itself is exiting, drops the agents and withdraws whatever was still running. A
   * verified compaction is not a change of conversation and must not reach here.
   */
  crossConversation(boundary: "rebound" | "ended"): void {
    this.#scopeRevision += 1;
    this.#lastTotals = null;
    if (boundary === "rebound") {
      this.#agents.rebindSource(this.#scope);
      return;
    }
    if (this.holdsWork()) {
      this.#ledger.noteCoverageGap(this.#scope);
      this.#withdrawal = "conversation-changed";
    }
    this.#agents.clearAgents(this.#scope);
  }

  /** The run is over. Nothing is carried into a later run. */
  retire(): void {
    this.#lastTotals = null;
    this.#ledger.retireScope(this.#scope);
    this.#agents.retireScope(this.#scope);
    this.#seenChildRequests.clear();
    this.#settledChildRequests.clear();
  }

  // --- evidence ------------------------------------------------------------

  /**
   * Record what one root hook states, and return the agents it ended.
   *
   * - A `PostToolUse` that actually launched background work adds one member. A
   *   `PreToolUse` intent, a failed launch, and a foreground agent add none.
   * - A successful `TaskStop` ends the one member it names. An agent's end stays with
   *   its own lifetime evidence.
   * - A `Stop` carrying `background_members` is a complete list: see {@link #applyList}.
   * - A `Stop` carrying only totals replaces the last reported ones; absent or
   *   unreadable totals are unknown, never a retained number and never a zero. A
   *   category whose totals disagree with the exact set, or that holds a member the
   *   provider could not key (`background_unidentified_kinds`), withdraws alone.
   */
  observeRootHook(evidence: NativeClaudeRootHookEvidence): readonly string[] {
    let ended = NO_ENDED_AGENTS;
    if (evidence.event.hook_event_name === "PostToolUse") {
      this.#withdrawal ??= "no-exact-census";
      if (evidence.ownsSession) ended = this.#noteStopped(evidence.event);
      const launch = readNativeClaudeBackgroundLaunch(evidence.event);
      if (launch !== null) this.#noteStarted(launch);
    } else if (evidence.event.hook_event_name === "Stop") {
      this.#noteRootStop(evidence);
    }
    this.#noteLane(ROOT_LANE);
    return ended;
  }

  /**
   * Record what one child hook states, and return the agents it ended.
   *
   * - `SubagentStart` is the ONE edge that makes an agent identity known.
   * - `PreToolUse` is a further execution edge for a known agent, and reopens one whose
   *   window had closed. A `PostToolUse` is one only when its request was not observed,
   *   the agent's evidence has a gap, or it launched background work; otherwise it is no
   *   newer than its request.
   * - A `PostToolUse` that launched background work is also the only proof that this
   *   agent owns that member, which is what turns its later turn boundary into a park.
   *   The member joins the census exactly like a root-launched one.
   * - `SubagentStop` closes the turn, never the agent by itself. Its list is the whole
   *   session's, exactly like the root's, so it corrects the set too.
   *
   * An agent this run never saw start has no lifetime here, but the work it launches or
   * stops is this session's work and is counted like any other.
   */
  observeChildHook(evidence: NativeClaudeChildHookEvidence): readonly string[] {
    this.#withdrawal ??= "no-exact-census";
    if (!evidence.owned) return NO_ENDED_AGENTS;
    const ended = this.#noteChildMembership(evidence);
    this.#noteLane(evidence.agentId);
    return ended;
  }

  /**
   * An agent started without a usable identity: the task count is one short until the
   * next complete list states it. The shell count stays as known as it was.
   */
  noteUnidentifiedAgentStart(): void {
    this.#withdrawal = "agent-uncertain";
    this.#ensureScope();
    this.#ledger.noteCoverageGap(this.#scope, ["task"]);
    this.#lastTotals = null;
  }

  /**
   * Record every start and end one transcript window holds, in file order, and return
   * the agents they ended. `listedThrough` is the position of a newer complete list,
   * which already names anything a row before it started; an end still counts there.
   */
  applyRecorded(
    changes: readonly NativeClaudePositionedBackgroundChange[],
    sourceToken: string,
    listedThrough: number | null,
  ): readonly string[] {
    if (changes.length > 0) this.#withdrawal = "no-exact-census";
    const ended: string[] = [];
    for (const change of changes) {
      if (change.end !== undefined) {
        ended.push(...this.settle(change.id, { sourceToken, offset: change.offset }, change.end).endedAgentIds);
      } else if (listedThrough === null || change.offset >= listedThrough) {
        // Only agents and Monitors are started from a row, and both are tasks.
        this.#noteStarted({ id: change.id, kind: "task" });
      }
    }
    return ended;
  }

  /**
   * Record one end, for a member, for an agent, or for whatever agent owned it. An id
   * this run never saw start counted for nothing, so its end moves no exact count; it
   * is remembered so that a late launch hook cannot count finished work.
   */
  settle(id: string, mark: Mark, end: NativeClaudeAgentEnd): NativeClaudeBackgroundSettlement {
    this.#ensureScope();
    const knownAgent = this.#agents.knowsAgent(id);
    const kind = this.#ledger.snapshot().members.find((member) => member.id === id)?.kind
      ?? (knownAgent ? "task" : undefined);
    const settled = this.#ledger.observeSettled(this.#scope, id, knownAgent);
    const repeated = settled.reason === "duplicate-settle";
    // Last-reported totals name no member, so an end this run cannot place reaches both.
    if (!repeated) this.#withdrawTotals(kind === undefined ? [] : [kind]);
    const lifetime = this.#agents.observeSettled(this.#scope, id, mark, end);
    return { changed: lifetime.changed || !repeated, endedAgentIds: lifetime.endedIds };
  }

  /**
   * A hole in one child's question census was observed now, so an end recorded for an
   * earlier turn of that child must not close it.
   */
  reopenAgentWindow(agentId: string, mark: Mark): void {
    this.#agents.observeAgentActivity(this.#scope, agentId, mark);
  }

  /** The evidence that speaks for this one agent was lost. Every other agent keeps its standing. */
  noteAgentGap(agentId: string): void {
    this.#agents.observeAgentGap(this.#scope, agentId);
  }

  // --- loss ----------------------------------------------------------------

  /**
   * The hook lane failed, or the caller took back every claim. Every start comes from
   * that lane, so both counts are unknown until the next complete list. An agent already
   * held stays counted meanwhile, because a gap is not a death.
   */
  noteLaneLoss(reason: Extract<NativeClaudeCountWithdrawalReason, `hook-${string}` | "invalidated">): void {
    this.#withdrawal = reason;
    this.#lastTotals = null;
    this.#ledger.noteCoverageGap(this.#scope);
    this.#agents.noteCoverageGap(this.#scope);
  }

  /**
   * Another file now stands where the transcript was, and ends unread in the old one
   * cannot be recovered. `listStated` says the `Stop` that found it stated the whole set.
   */
  noteSourceReplaced(listStated: boolean): void {
    this.#withdrawal = "transcript-replaced";
    this.#agents.noteCoverageGap(this.#scope);
    if (listStated) return;
    this.#ledger.noteCoverageGap(this.#scope);
    this.#lastTotals = null;
  }

  /**
   * Part of the transcript cannot be read. Most ends are read there, so losing it while
   * work is running can hide one: the counts it can reach are unknown until the next
   * complete list. With nothing running there is no end to hide.
   */
  noteTranscriptLoss(reason: NativeClaudeAcquisitionGapReason, scope: NativeClaudeTranscriptLossScope): void {
    if (!scope.justListed && this.holdsWork()) {
      // Work an agent launched is held here too, so agents alone can only hide a task's end.
      const kinds: readonly NativeClaudeBackgroundKind[] = this.#ledger.snapshot().members.length > 0 ? [] : ["task"];
      this.#ledger.noteCoverageGap(this.#scope, kinds);
      this.#withdrawTotals(kinds);
      if (scope.agentsAffected) this.#agents.noteCoverageGap(this.#scope);
    }
    // A loss only explains a count it removed itself.
    const after = this.counts();
    if ((scope.countsBefore.tasks !== null && after.tasks === null)
      || (scope.countsBefore.shells !== null && after.shells === null)) this.#withdrawal = `transcript-${reason}`;
  }

  // --- replay fence --------------------------------------------------------

  /** True when this child request's definitive close was already consumed. */
  isSettledRequest(requestId: string): boolean {
    return this.#settledChildRequests.has(requestId);
  }

  /**
   * Tombstone one child request that is definitively over: its own `PostToolUse`, or a
   * failed close the status reducer accepted for that exact owned request.
   */
  settleRequest(requestId: string): void {
    this.#settledChildRequests.add(requestId);
    evictOldest(this.#settledChildRequests, MAX_SEEN_CHILD_REQUEST_KEYS);
  }

  // --- queries -------------------------------------------------------------

  /**
   * The pair this run may publish: the ledger's exact set whenever it is known,
   * otherwise the last root `Stop` totals, otherwise unknown, decided CATEGORY by
   * CATEGORY so a hole in one never erases the other.
   *
   * The task count is the DISTINCT UNION of the ledger's task members and the live
   * agents, and an id in both is ONE task. The union only ever applies to an exact
   * ledger set: nothing in a total says whether it already includes an agent, so totals
   * stand for tasks only while no agent is held.
   *
   * An agent whose evidence has a gap still counts. Only a hole in the set itself makes
   * a count unknown.
   */
  counts(): NativeClaudeBackgroundCoverage {
    const coverage = this.#ledger.coverage();
    const totals = this.#lastTotals;
    const shells = coverage.shells ?? totals?.shells ?? null;
    const agents = this.#agents.liveIds();
    if (coverage.tasks === null) return { tasks: agents.length > 0 ? null : totals?.tasks ?? null, shells };
    const members = this.#ledger.snapshot().members;
    const taskIds = new Set(members.filter((member) => member.kind === "task").map((member) => member.id));
    for (const id of agents) taskIds.add(id);
    return { tasks: taskIds.size, shells };
  }

  /** True while anything this run counts is still running. */
  holdsWork(): boolean {
    return this.#ledger.snapshot().members.length > 0 || this.#agents.liveIds().length > 0;
  }

  /** True when this run saw this agent start, whether or not it is still running. */
  knowsAgent(id: string): boolean {
    return this.#agents.knowsAgent(id);
  }

  /** True while no membership was ever recorded or stated, so an empty baseline would hide nothing. */
  isUnobserved(): boolean {
    return this.#ledger.snapshot().scopeToken === null && this.#lastTotals === null;
  }

  /**
   * This run's background work for one review request: the distinct union of the list
   * that request carried, minus what this run saw end, with everything this run holds.
   *
   * An empty union is idle only while nothing could have been missed: a hole that opened
   * after the last complete list makes its side unknown.
   */
  reviewReading(listed: readonly NativeClaudeBackgroundMember[]): NativeReviewBackgroundReading {
    const tasks = new Set<string>();
    const shells = new Set<string>();
    const add = (id: string, kind: NativeClaudeBackgroundKind): void => {
      if (!tasks.has(id) && !shells.has(id)) (kind === "shell" ? shells : tasks).add(id);
    };
    for (const member of this.#ledger.snapshot().members) add(member.id, member.kind);
    for (const member of listed) if (!this.#hasEnded(member.id)) add(member.id, member.kind);
    const inFlight = tasks.size + shells.size;
    for (const id of this.#agents.liveIds()) add(id, "task");
    const running = tasks.size + shells.size;
    const lost = this.#ledger.lostCoverage();
    const tasksUnproved = running === 0 && lost.tasks;
    const shellsUnproved = running === 0 && lost.shells;
    const waiting = running - inFlight;
    return {
      tasks: tasksUnproved ? null : tasks.size,
      shells: shellsUnproved ? null : shells.size,
      revision: `${this.#scope}:${this.#scopeRevision + this.#ledger.startRevision + this.#agents.startRevision}`,
      ...(tasksUnproved || shellsUnproved
        ? { detail: "background work this session started may still be active, but its state could not be confirmed" }
        : waiting > 0
          ? { detail: `${waiting} agent(s) are waiting to continue or have not been collected yet` }
          : {}),
    };
  }

  /** Why the latest step withdrew a count. Taking it clears it, so it explains one publication. */
  takeWithdrawalReason(): NativeClaudeCountWithdrawalReason {
    const reason = this.#withdrawal ?? "unattributed";
    this.#withdrawal = null;
    return reason;
  }

  // --- internals -----------------------------------------------------------

  #noteRootStop(evidence: NativeClaudeRootHookEvidence): void {
    // A change of conversation in this same step already withdrew first.
    this.#withdrawal ??= evidence.refusedSnapshot ? "snapshot-rejected" : "snapshot-incomplete";
    if (evidence.refusedSnapshot) {
      // There is no list to read, and no partial projection of it survives.
      this.#ensureScope();
      this.#ledger.noteCoverageGap(this.#scope);
      this.#lastTotals = null;
      return;
    }
    const members = readNativeClaudeBackgroundMembers(evidence.event);
    if (members !== null) {
      this.#applyList(members, ROOT_LANE, null, evidence.readMark());
      return;
    }
    const totals = readBackgroundCounts(evidence.event);
    const kindGaps = readBackgroundKindGaps(evidence.event);
    // A category the provider could not key states no last-reported number for
    // that category; the categories it did key still do.
    this.#lastTotals = totals === null
      ? null
      : {
        tasks: kindGaps.includes("task") ? null : totals.tasks,
        shells: kindGaps.includes("shell") ? null : totals.shells,
      };
    const holes = new Set<NativeClaudeBackgroundKind>(kindGaps);
    if (totals !== null) {
      const coverage = this.#ledger.coverage();
      if (coverage.tasks !== null && coverage.tasks !== totals.tasks) holes.add("task");
      if (coverage.shells !== null && coverage.shells !== totals.shells) holes.add("shell");
    }
    if (holes.size > 0) this.#ledger.noteCoverageGap(this.#scope, [...holes]);
  }

  #noteChildMembership(
    { event, agentId, requestId, mark }: Extract<NativeClaudeChildHookEvidence, { owned: true }>,
  ): readonly string[] {
    switch (event.hook_event_name) {
      case "SubagentStart":
        this.#agents.observeAgentStart(this.#scope, agentId, mark);
        return NO_ENDED_AGENTS;
      case "PreToolUse":
        if (this.#consumeChildRequest(event, agentId, requestId)) {
          this.#agents.observeAgentActivity(this.#scope, agentId, mark);
        }
        return NO_ENDED_AGENTS;
      case "PostToolUse": {
        // A replayed child result is not a newer execution edge. It is dropped BEFORE
        // anything is admitted, so replay cannot resurrect an ended agent or hand it
        // ownership of a member that ended long ago.
        if (!this.#consumeChildRequest(event, agentId, requestId)) return NO_ENDED_AGENTS;
        const ended = this.#noteStopped(event);
        const launch = readNativeClaudeBackgroundLaunch(event);
        if (launch === null) {
          // This result may land after the turn boundary its own request preceded.
          // Without a request id, nothing links the two.
          const requestObserved = requestId !== null
            && this.#seenChildRequests.has(childRequestKey(agentId, "PreToolUse", requestId));
          this.#agents.observeAgentResult(this.#scope, agentId, requestObserved, mark);
          return ended;
        }
        this.#agents.observeAgentActivity(this.#scope, agentId, mark);
        // A launch the LEDGER refuses because that member already settled is not fresh
        // ownership: the member's own end landed before this launch edge did.
        if (this.#noteStarted(launch).reason !== "late-start-after-settle") {
          this.#agents.observeOwnership(this.#scope, agentId, launch.id, mark);
        }
        return ended;
      }
      case "SubagentStop": {
        // `null` means the boundary carried no readable list, so this observer cannot
        // show the agent owned nothing and claims no end.
        const members = readNativeClaudeBackgroundMembers(event);
        if (members !== null) this.#applyList(members, agentId, agentId, mark);
        this.#agents.observeTurnEnd(this.#scope, agentId, members?.map((member) => member.id) ?? null, mark);
        return NO_ENDED_AGENTS;
      }
      default:
        return NO_ENDED_AGENTS;
    }
  }

  /**
   * Correct this run's work from one complete list, sent by `lane`. Whatever was lost
   * before it, both counts are exact again.
   *
   * Hooks from different agents can overtake each other, so a list is only certain to
   * know what was recorded when its own lane's PREVIOUS hook arrived; the caller notes
   * this hook only after the list was applied. Work recorded after that stands until the
   * next list. A lane with no previous hook, such as one of Claude's own side agents,
   * can add work and state both counts, but it ends nothing.
   */
  #applyList(
    members: readonly NativeClaudeBackgroundMember[],
    lane: string,
    self: string | null,
    mark: Mark,
  ): void {
    this.#ensureScope();
    const known = this.#lanes.get(lane);
    this.#ledger.applyCompleteSnapshot(this.#scope, members, known?.work ?? 0, self);
    const running = new Set(this.#ledger.snapshot().members.map((member) => member.id));
    this.#agents.reconcile(this.#scope, running, known?.agents ?? 0, self, mark);
    this.#lastTotals = null;
  }

  /** Remember how much this run knew when `lane`'s latest hook arrived. */
  #noteLane(lane: string): void {
    this.#lanes.delete(lane);
    this.#lanes.set(lane, { work: this.#ledger.revision, agents: this.#agents.revision });
    evictOldest(this.#lanes, MAX_LIST_LANES);
  }

  /** Record one start. A repeat, or a start for work that already ended, changes nothing. */
  #noteStarted(member: NativeClaudeBackgroundMember): NativeClaudeBackgroundOutcome {
    this.#ensureScope();
    const observation = this.#ledger.observeStarted(this.#scope, member);
    if (observation.reason === "capacity") this.#withdrawal = "launch-untracked";
    if (observation.outcome !== "ignored") this.#withdrawTotals([member.kind]);
    return observation;
  }

  /** Record the member one successful `TaskStop` ended, and return the agents that ended with it. */
  #noteStopped(event: NativeHookEvent): readonly string[] {
    const stopped = event.background_stopped;
    if (stopped === undefined || this.#agents.knowsAgent(stopped)) return NO_ENDED_AGENTS;
    return this.settle(stopped, null, "stopped").endedAgentIds;
  }

  /**
   * True once for each child-scoped tool edge of one request of one agent. A request is
   * issued exactly once, so a repeat is the same result arriving twice, and any edge of
   * a request already answered is older evidence. `PreToolUse` and `PostToolUse` share
   * the id, so the event name is part of the key.
   *
   * The protocol permits omitting the id, and two different launches without one must
   * not collapse into each other, so the launched member's own id then stands in. An
   * edge with neither shares the one fallback slot, which costs it a window reopen and
   * nothing else.
   */
  #consumeChildRequest(event: NativeHookEvent, agentId: string, requestId: string | null): boolean {
    if (requestId !== null && this.#settledChildRequests.has(requestId)) return false;
    const launchId = requestId === null ? readNativeClaudeBackgroundLaunch(event)?.id ?? "" : "";
    const key = childRequestKey(agentId, event.hook_event_name, requestId, launchId);
    if (this.#seenChildRequests.has(key)) return false;
    this.#seenChildRequests.add(key);
    if (event.hook_event_name === "PostToolUse" && requestId !== null) this.settleRequest(requestId);
    evictOldest(this.#seenChildRequests, MAX_SEEN_CHILD_REQUEST_KEYS);
    return true;
  }

  /**
   * Bind the ledger to this run before its first membership edge. A run the host
   * launched already holds a known-empty baseline; any other run is ADOPTED, which
   * tracks members but publishes nothing until a complete list proves the set whole.
   */
  #ensureScope(): void {
    if (this.#ledger.snapshot().scopeToken === null) this.#ledger.adoptRootSession(this.#scope);
  }

  /**
   * Withdraw the last reported totals for exactly the categories an edge contradicts.
   * An edge that names no category withdraws both, because a hole nobody can attribute
   * is a hole in the whole census.
   */
  #withdrawTotals(kinds: readonly NativeClaudeBackgroundKind[]): void {
    const totals = this.#lastTotals;
    if (totals === null) return;
    const tasks = kinds.length === 0 || kinds.includes("task") ? null : totals.tasks;
    const shells = kinds.length === 0 || kinds.includes("shell") ? null : totals.shells;
    this.#lastTotals = tasks === null && shells === null ? null : { tasks, shells };
  }

  /** True when this run positively saw this id end and does not hold it active again. */
  #hasEnded(id: string): boolean {
    if (this.#agents.knowsAgent(id)) return !this.#agents.liveIds().includes(id);
    return this.#ledger.hasFinished(this.#scope, id);
  }
}

/** True when this root `Stop` states the run's background work, as a list or as totals. */
export function statesBackgroundCensus(event: NativeHookEvent): boolean {
  return readNativeClaudeBackgroundMembers(event) !== null || readBackgroundCounts(event) !== null;
}

/** Key of one child-scoped tool edge in the bounded seen-request memory. */
function childRequestKey(agentId: string, hookEventName: string, requestId: string | null, launchId = ""): string {
  return `${agentId}\u0000${hookEventName}\u0000${requestId ?? ""}\u0000${launchId}`;
}

/** Drop the oldest entries of an insertion-ordered memory until it fits its bound. */
function evictOldest(memory: Map<string, unknown> | Set<string>, bound: number): void {
  while (memory.size > bound) {
    const oldest = memory.keys().next();
    if (oldest.done) break;
    memory.delete(oldest.value);
  }
}

/**
 * One ROOT `Stop` payload's own totals, or unknown. A missing or malformed snapshot is
 * never turned into a 0/0 that the provider did not state.
 */
function readBackgroundCounts(event: NativeHookEvent): NativeHookBackgroundCounts | null {
  const counts = (event as { background_counts?: unknown }).background_counts;
  if (!isRecord(counts)) return null;
  const tasks = counts.tasks;
  const shells = counts.shells;
  if (typeof tasks !== "number" || typeof shells !== "number") return null;
  if (!Number.isSafeInteger(tasks) || !Number.isSafeInteger(shells) || tasks < 0 || shells < 0) return null;
  return { tasks, shells };
}

/**
 * The closed count categories this `Stop` says it held an active member of WITHOUT a
 * usable id. Empty when it carried no such claim. A present-but-unreadable claim names
 * nothing, which is the widest reading: every category withdraws rather than guessing
 * which half of the census a malformed statement was talking about.
 */
function readBackgroundKindGaps(event: NativeHookEvent): readonly NativeClaudeBackgroundKind[] {
  const raw = (event as { background_unidentified_kinds?: unknown }).background_unidentified_kinds;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0) return [...NATIVE_CLAUDE_BACKGROUND_KINDS];
  const kinds: NativeClaudeBackgroundKind[] = [];
  for (const entry of raw) {
    if (!isNativeClaudeBackgroundKind(entry)) return [...NATIVE_CLAUDE_BACKGROUND_KINDS];
    if (!kinds.includes(entry)) kinds.push(entry);
  }
  return kinds;
}
