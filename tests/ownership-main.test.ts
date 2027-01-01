import assert from "node:assert/strict";
import test from "node:test";

import { REPLACE_RETRY_MS } from "../src/replace-file";
import type { NativeInstanceView } from "../src/session-host/instances";
import {
  CLAUDE_RESTORE_WAIT_DEADLINE_MS,
  CLAUDE_RESTORE_WAIT_INTERVAL_MS,
} from "../src/session-host/native-cli-launch";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { REMOTE_PLACEMENT_EXPIRY_DAYS, REMOTE_ROSTER_SETTLE_MS } from "../src/session-host/remote-placements";
import {
  RosterOwner,
  unavailableRowId,
  type RosterManagerReads,
  type RosterOwnerPorts,
} from "../src/session-host/roster-owner";
import { RosterRetrySchedule, type RosterRetryTarget } from "../src/session-host/roster-retry";
import {
  RosterPersistence,
  type RosterPersistencePorts,
  type RosterProjection,
} from "../src/session-host/roster-persistence";
import {
  MAX_ROSTER_ENTRIES,
  ROSTER_STORE_VERSION,
  isLocalRosterEntry,
  type HostStateHandle,
  type RosterEntry,
  type StoredRoster,
  type StoredRosterEntry,
} from "../src/session-host/roster-store";
import { sessionBackendDisplayLabel } from "../src/session-host/session-backend";

function local(slotId: string): RosterEntry {
  return { slotId };
}

function rosterOf(entries: readonly StoredRosterEntry[]): StoredRoster {
  return { version: ROSTER_STORE_VERSION, entries };
}

function projectionOf(
  entries: readonly StoredRosterEntry[],
  inactive: ReadonlySet<StoredRosterEntry> = new Set(),
): RosterProjection {
  return { roster: rosterOf(entries), inactive };
}

function makeHandle(overrides: Partial<HostStateHandle> = {}): HostStateHandle {
  return {
    agentDir: "agent",
    hostId: "host",
    ownershipPath: "ownership",
    roster: undefined,
    problem: undefined,
    persist: () => true,
    release: () => true,
    ...overrides,
  };
}

function notices(errors: string[], updates: Array<{ shown: string; next: string | undefined }> = []) {
  return {
    showError(message: string): void { errors.push(message); },
    updateError(shown: string, next: string | undefined): void { updates.push({ shown, next }); },
  };
}

/** A hermetic owner fixture; no test uses the production filesystem or timers. */
function makeOwner(overrides: Partial<RosterPersistencePorts> = {}): RosterPersistence {
  return new RosterPersistence({
    handle: () => undefined,
    projection: () => projectionOf([]),
    beforeProjection: () => undefined,
    localSlotIds: () => [],
    agentDir: () => "agent",
    sidebar: () => undefined,
    shutdownRequested: () => false,
    bell: () => undefined,
    redraw: () => undefined,
    pruneAssociations: async () => ({ status: "completed", removed: 0, retained: 0, preserved: 0 }),
    schedule: () => undefined,
    ...overrides,
  });
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("disabled stores stop before projection and an unchanged baseline does not save", () => {
  let projections = 0;
  let beforeProjection = 0;
  let redraws = 0;
  const errors: string[] = [];
  const damaged = makeHandle({ problem: "damaged roster" });
  const disabled = makeOwner({
    handle: () => damaged,
    projection: () => {
      projections += 1;
      return projectionOf([]);
    },
    beforeProjection: () => { beforeProjection += 1; },
    sidebar: () => notices(errors),
    redraw: () => { redraws += 1; },
  });
  assert.equal(disabled.persist(), "disabled");
  assert.equal(disabled.persist(), "disabled");
  assert.equal(projections, 0, "a damaged store never reaches expiry or projection");
  assert.equal(beforeProjection, 0);
  assert.deepEqual(errors, ["damaged roster"], "the bounded problem is reported once");
  assert.equal(redraws, 1);

  let saves = 0;
  const healthy = makeHandle({
    persist: () => {
      saves += 1;
      return true;
    },
  });
  const current = projectionOf([local("slot-a")]);
  const events: string[] = [];
  const unchanged = makeOwner({
    handle: () => healthy,
    beforeProjection: () => { events.push("before"); },
    projection: () => {
      events.push("projection");
      return current;
    },
  });
  unchanged.seed();
  events.length = 0;
  assert.equal(unchanged.persist(), "unchanged");
  assert.deepEqual(events, ["before", "projection"], "expiry precedes projection only after the store checks");
  assert.equal(saves, 0, "the seeded durable projection is not rewritten");
  assert.equal(unchanged.omissions(), undefined);
});

test("fitted omissions are announced and pruning retains omitted canonical slots", async () => {
  const omitted = local(`slot-${MAX_ROSTER_ENTRIES}`);
  const entries: RosterEntry[] = [
    ...Array.from({ length: MAX_ROSTER_ENTRIES }, (_unused, index) => local(`slot-${index}`)),
    omitted,
  ];
  const current: RosterProjection = projectionOf(entries, new Set<StoredRosterEntry>([omitted]));
  const slots = entries.map((entry) => entry.slotId);
  const saves: StoredRoster[] = [];
  const pruned: Array<ReadonlySet<string>> = [];
  const errors: string[] = [];
  let bells = 0;
  const state = makeHandle({
    persist(roster: StoredRoster): boolean {
      saves.push(roster);
      return true;
    },
  });
  const owner = makeOwner({
    handle: () => state,
    projection: () => current,
    localSlotIds: () => slots,
    sidebar: () => notices(errors),
    bell: () => { bells += 1; },
    pruneAssociations: async (_stateRoot, retained) => {
      pruned.push(new Set(retained));
      return { status: "completed", removed: 0, retained: retained.size, preserved: 0 };
    },
  });

  assert.equal(owner.persist(), "persisted");
  assert.equal(saves.length, 1);
  assert.equal(saves[0].entries.length, MAX_ROSTER_ENTRIES);
  assert.equal(saves[0].entries.some((entry) => isLocalRosterEntry(entry) && entry.slotId === omitted.slotId), false);
  assert.deepEqual(owner.omissions(), { inactive: 1, active: 0 });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /1 inactive entry/);
  assert.equal(bells, 1);

  await settle();
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].has(omitted.slotId), true, "an omitted slot is not treated as removed");
  assert.deepEqual([...pruned[0]].sort(), [...slots].sort());

  assert.equal(owner.persist(), "unchanged");
  assert.equal(saves.length, 1, "the same fitted serialization is suppressed");
  assert.equal(errors.length, 1, "unchanged omissions do not repeat the bell or notice");
  assert.equal(bells, 1);
  await settle();
  assert.equal(pruned.length, 1, "the same membership does not prune twice");
});

test("a delayed refused retry cannot overwrite a newer committed projection", async () => {
  let current = projectionOf([local("old")]);
  let refusing = true;
  const attempts: string[] = [];
  const committed: string[] = [];
  const state: HostStateHandle = {
    ...makeHandle(),
    get saveRefused(): boolean { return refusing; },
    persist(roster: StoredRoster): boolean {
      const serialized = JSON.stringify(roster);
      attempts.push(serialized);
      if (refusing) return false;
      committed.push(serialized);
      return true;
    },
  };
  const retries: Array<() => void> = [];
  const delays: number[] = [];
  const owner = makeOwner({
    handle: () => state,
    projection: () => current,
    schedule: (callback, milliseconds) => {
      retries.push(callback);
      delays.push(milliseconds);
    },
  });

  assert.equal(owner.persist(), "failed");
  assert.equal(attempts.length, 1);
  assert.equal(owner.hasPendingSave(), true);
  assert.equal(retries.length, 1);
  const firstRetry = retries.shift();
  assert.ok(firstRetry);
  firstRetry();
  assert.equal(attempts.length, 2, "the actual retry transition runs");
  assert.equal(retries.length, 1, "the still-refused save schedules its next bounded attempt");
  assert.ok(delays.every((milliseconds) => milliseconds === REPLACE_RETRY_MS));

  current = projectionOf([local("new")]);
  refusing = false;
  assert.equal(owner.persist(), "persisted");
  assert.equal(committed.length, 1);
  assert.equal(committed[0], JSON.stringify(current.roster));
  assert.equal(owner.hasPendingSave(), false, "the newer save supersedes the old refusal");

  const staleRetries = retries.splice(0);
  assert.equal(staleRetries.length, 1);
  for (const retry of staleRetries) retry();
  assert.equal(attempts.length, 3, "the delayed old callback does not attempt its old roster");
  assert.equal(committed.length, 1);
  assert.equal(owner.persist(), "unchanged", "the newer committed projection remains the baseline");
  assert.equal(attempts.length, 3);
  await settle();
});

test("association pruning fences stale membership and shutdown while handoffs drain", async () => {
  let slots = ["slot-a"];
  let current = projectionOf([local("slot-a")]);
  let shutdown = false;
  const state = makeHandle();
  const handoffs: Array<{ retained: ReadonlySet<string>; release: () => void }> = [];
  const pruned: Array<{ retained: ReadonlySet<string>; stillCurrent: () => boolean }> = [];
  const owner = makeOwner({
    handle: () => state,
    projection: () => current,
    localSlotIds: () => slots,
    shutdownRequested: () => shutdown,
    awaitRemovedSlotHandoffs: (retained) => new Promise<void>((resolve) => {
      handoffs.push({ retained, release: resolve });
    }),
    pruneAssociations: async (_stateRoot, retained, stillCurrent) => {
      pruned.push({ retained: new Set(retained), stillCurrent });
      return { status: "completed", removed: 0, retained: retained.size, preserved: 0 };
    },
  });

  assert.equal(owner.persist(), "persisted");
  assert.equal(handoffs.length, 1);
  assert.equal(pruned.length, 0, "pruning waits for removed-slot handoffs");
  slots = ["slot-b"];
  current = projectionOf([local("slot-b")]);
  assert.equal(owner.persist(), "persisted");
  assert.equal(handoffs.length, 2);

  handoffs[0].release();
  await settle();
  assert.equal(pruned.length, 0, "the first membership is stale after the second commit");
  handoffs[1].release();
  await settle();
  assert.equal(pruned.length, 1);
  assert.deepEqual([...pruned[0].retained], ["slot-b"]);
  assert.equal(pruned[0].stillCurrent(), true);

  slots = ["slot-c"];
  current = projectionOf([local("slot-c")]);
  assert.equal(owner.persist(), "persisted");
  assert.equal(handoffs.length, 3);
  shutdown = true;
  handoffs[2].release();
  await settle();
  assert.equal(pruned.length, 1, "shutdown prevents a stale asynchronous prune");
});

test("startup pruning requires a positively read, healthy roster", async () => {
  let state = makeHandle({ roster: undefined });
  let handoffs = 0;
  let prunes = 0;
  const owner = makeOwner({
    handle: () => state,
    localSlotIds: () => ["slot-a"],
    awaitRemovedSlotHandoffs: () => {
      handoffs += 1;
      return Promise.resolve();
    },
    pruneAssociations: async () => {
      prunes += 1;
      return { status: "completed", removed: 0, retained: 0, preserved: 0 };
    },
  });

  owner.pruneAfterRead();
  await settle();
  assert.equal(handoffs, 0, "a missing roster authorizes no removal");
  state = makeHandle({ roster: rosterOf([]), problem: "unreadable" });
  owner.pruneAfterRead();
  await settle();
  assert.equal(handoffs, 0, "a read problem authorizes no removal");
  state = makeHandle({ roster: rosterOf([]) });
  owner.pruneAfterRead();
  await settle();
  assert.equal(handoffs, 1);
  assert.equal(prunes, 1, "a positively read roster authorizes its membership prune");
});

type PeerRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const OTHER_CONVERSATION = "22222222-2222-4222-8222-222222222222";

function rowView(id: string, overrides: Partial<NativeInstanceView> = {}): NativeInstanceView {
  return {
    id,
    label: id,
    workspace: "/work",
    agentDir: "/agent",
    lifecycle: "alive",
    busy: null,
    pendingInput: null,
    inputSurface: false,
    nativeSession: null,
    hasLiveProcess: true,
    activity: [],
    ...overrides,
  };
}

const EXITED = { lifecycle: "exited", hasLiveProcess: false } as const;

function saved(slotId: string, sessionId = `session-${slotId}`): RosterEntry {
  return { slotId, sessionId, workspace: "/work", persistence: "saved" };
}

function claudeSlot(slotId: string, conversationId = CONVERSATION): RosterEntry {
  return { slotId, workspace: "/work", backend: "claude", nativeTargetId: "claude", nativeConversationId: conversationId };
}

/** One roster owner over a listing the test edits like a manager would. */
function makeRoster(stored: readonly StoredRosterEntry[] = [], overrides: Partial<RosterOwnerPorts> = {}, activeSlotId?: string) {
  const host = {
    listing: [] as NativeInstanceView[],
    reads: {} as Partial<RosterManagerReads>,
    snapshot: undefined as PeerUiSnapshot | undefined,
    displayed: undefined as string | undefined,
    now: 0,
    today: 1_000,
  };
  const roster = new RosterOwner({
    manager: () => ({ list: () => host.listing, ...host.reads }),
    peerSnapshot: () => host.snapshot,
    displayedRow: () => host.displayed,
    reopening: () => false,
    clock: { now: () => host.now, today: () => host.today },
    ...overrides,
  });
  roster.hydrate({ ...rosterOf(stored), ...(activeSlotId === undefined ? {} : { activeSlotId }) }, () => undefined);
  return {
    host,
    roster,
    /** Show one accepted peer snapshot, as the sidebar would before it is observed. */
    observe(hosts: readonly PeerUiHost[] | null, savedHosts?: readonly PeerUiHost[]): boolean {
      const previous = host.snapshot;
      host.snapshot = peers(hosts, savedHosts);
      return roster.observePeers(host.snapshot, previous);
    },
    /** The stored order as short names: a slot id, or `host/owner`. */
    stored: () => roster.projection().roster.entries.map((entry) =>
      isLocalRosterEntry(entry) ? entry.slotId : `${entry.hostId}/${entry.owner.id}`),
  };
}

function peerRow(id: string, rosterSlotId?: string): PeerRow {
  return {
    id,
    ...(rosterSlotId === undefined ? {} : { rosterSlotId }),
    label: id,
    workspace: "/remote",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: null,
    pendingInput: null,
    inputSurface: false,
    activity: [],
    nativeSession: null,
    backgroundTasks: null,
    backgroundShells: null,
    activeTasks: null,
    activeShells: null,
  };
}

function peerHost(id: string, hostRunId: string | null, rows: readonly PeerRow[] | null,
  state: PeerUiHost["roster"]["state"] = "current"): PeerUiHost {
  return {
    id,
    label: id,
    host: "peer.example",
    port: 1,
    state: state === "current" ? "connected" : "disconnected",
    fingerprint: null,
    message: null,
    reconnectSuppressed: false,
    previouslyConnected: true,
    roster: { state, rows, hostRunId },
  };
}

function peers(hosts: readonly PeerUiHost[] | null, savedHosts?: readonly PeerUiHost[]): PeerUiSnapshot {
  return {
    revision: 1,
    status: "ready",
    settings: null,
    identityFingerprint: null,
    listener: { state: "off", host: null, port: null, message: null },
    hosts,
    ...(savedHosts === undefined ? {} : { savedHosts }),
    trustedPeers: null,
    consents: [],
    notice: null,
  };
}

test("a row created while its slot is reserved joins that slot before and after the synchronous notification", () => {
  const { host, roster, stored } = makeRoster([saved("a"), saved("b")]);
  const seen: string[] = [];
  const result = roster.adoptDuring("a", () => {
    host.listing = [rowView("row-1")];
    seen.push(roster.slotForRow("row-1")); // the inventory asks before the roster adopts
    roster.adopt(host.listing);
    seen.push(roster.slotForRow("row-1"));
    return "created";
  });
  assert.equal(result, "created");
  assert.deepEqual(seen, ["a", "a"]);
  assert.equal(roster.rowOfSlot("a"), "row-1");
  assert.deepEqual(stored(), ["a", "b"], "the reserved slot keeps its position");

  // Outside the reservation a row starts its own slot at the end.
  host.listing = [...host.listing, rowView("row-2")];
  assert.equal(roster.slotForRow("row-2"), "row-2");
  roster.adopt(host.listing);
  assert.deepEqual(stored(), ["a", "b", "row-2"]);

  // A create that throws releases its reservation.
  assert.throws(() => roster.adoptDuring("b", () => { throw new Error("spawn"); }), /spawn/);
  assert.equal(roster.slotForRow("row-3"), "row-3");
  assert.equal(roster.withoutRow("b"), true);
});

test("a reserved slot that is gone is never recreated by the row that wanted it", () => {
  const { host, roster, stored } = makeRoster([saved("a")]);
  assert.equal(roster.forgetUnavailable("a"), true);
  host.listing = [rowView("row-1")];
  roster.adoptDuring("a", () => roster.adopt(host.listing));
  assert.deepEqual(stored(), ["row-1"]);
});

test("reconciliation requests during a pass or a held removal run once, later", async () => {
  const { roster } = makeRoster();
  const events: string[] = [];
  const request = (): boolean => roster.reconcile(() => {
    events.push("pass");
    if (events.length === 1) {
      assert.equal(request(), false);
      assert.equal(request(), false);
    }
  }, () => { events.push("later"); request(); });
  assert.equal(request(), true);
  assert.deepEqual(events, ["pass"]);
  await settle();
  assert.deepEqual(events, ["pass", "later", "pass"], "two requests during one pass become one follow-up");

  events.length = 0;
  const outcome = roster.withoutReconciling(() => {
    assert.equal(roster.withoutReconciling(() => request()), false);
    return request() ? "ran" : "held"; // leaving the inner hold does not end the outer one
  });
  assert.equal(outcome, "held");
  assert.deepEqual(events, []);
  await settle();
  assert.deepEqual(events, ["later", "pass"]);

  assert.throws(() => roster.reconcile(() => { throw new Error("pass"); }, () => undefined), /pass/);
  assert.equal(roster.reconcile(() => undefined, () => undefined), true, "a failed pass does not block the next one");
});

test("a replacement takes the old slot only once the old row is closed", () => {
  const { host, roster, stored } = makeRoster();
  host.listing = [rowView("a", EXITED), rowView("b")];
  roster.adopt(host.listing);
  host.listing = [...host.listing, rowView("a2", { nativeSession: { sessionId: "resumed", epoch: 1, name: "Resumed" } })];
  roster.adopt(host.listing);
  roster.rememberActiveRow("a2");
  const before = JSON.stringify(roster.projection().roster);

  const named: string[] = [];
  const refused = roster.replaceRow("a", "a2", () => {
    named.push(roster.slotForRow("a2"));
    return false;
  });
  assert.deepEqual(refused, { removed: false, transferred: false });
  assert.throws(() => roster.replaceRow("a", "a2", () => { throw new Error("close"); }), /close/);
  assert.equal(roster.slotForRow("a2"), "a2", "a refused or thrown close gives the replacement its own slot back");
  assert.equal(roster.selectable("a"), true);
  assert.equal(JSON.stringify(roster.projection().roster), before, "order, records and active slot are unchanged");

  const closed = roster.replaceRow("a", "a2", () => {
    named.push(roster.slotForRow("a2"));
    host.listing = host.listing.filter((view) => view.id !== "a");
    // The manager reports the closure synchronously; adopting here would forget slot "a".
    assert.equal(roster.reconcile(() => roster.adopt(host.listing), () => undefined), false);
    return true;
  });
  assert.deepEqual(closed, { removed: true, transferred: true });
  assert.deepEqual(named, ["a", "a"], "the inventory published by the close already names the old slot");
  assert.deepEqual(stored(), ["a", "b"]);
  assert.equal(roster.projection().roster.activeSlotId, "a");
  assert.equal(roster.slotHolding("a2"), "a");

  // A late listing that still names the closed row cannot bring it back.
  roster.adopt([rowView("a", EXITED), ...host.listing]);
  assert.equal(roster.row("a"), undefined);
  assert.deepEqual(stored(), ["a", "b"]);
  assert.equal(roster.rowOfSlot("a"), "a2");
});

test("reopening keeps the slot and its place, and a stale attempt changes nothing", () => {
  const { host, roster, stored } = makeRoster([saved("a"), saved("b")]);
  host.listing = [rowView("row-1", EXITED)];
  roster.adoptDuring("a", () => roster.adopt(host.listing));
  const attempt = roster.reopen("row-1");
  const stale = roster.reopen("row-1");
  assert.ok(attempt && stale);
  assert.equal(attempt.identity, "session-a");
  assert.equal(attempt.unchanged(), true);
  host.listing = [rowView("row-1")];
  assert.equal(attempt.unchanged(), false, "a row that runs again is not reopened");
  host.listing = [rowView("row-1", EXITED)];

  attempt.presentUnavailable("reopening");
  roster.withoutReconciling(() => { host.listing = []; attempt.vacate(); });
  roster.adopt(host.listing);
  assert.equal(roster.withoutRow("a"), true, "the slot outlives its closed row");
  assert.equal(stale.unchanged(), false);
  assert.deepEqual(stored(), ["a", "b"]);
  assert.deepEqual(roster.order(), [{ kind: "local", id: unavailableRowId("a") }]);

  attempt.begin();
  attempt.adoptDuring(() => { host.listing = [rowView("row-2")]; roster.adopt(host.listing); });
  assert.equal(attempt.currentRow(), "row-2");
  assert.deepEqual(stored(), ["a", "b"]);

  // The slot is then removed with its row: its old attempt may no longer write.
  host.listing = [];
  roster.adopt(host.listing);
  attempt.keepProblem("too late");
  assert.deepEqual(stored(), ["b"]);
  assert.equal(roster.reopen("row-2"), undefined);
  assert.equal(roster.reopen(unavailableRowId("a")), undefined);
});

test("a settled restore is judged by proof, and its problem clears once a live row proves it", () => {
  const { host, roster } = makeRoster([claudeSlot("a")]);
  let proved = false;
  host.reads = {
    hasProvedNativeConversation: () => proved,
    readNativeConversationIdentity: () => ({ targetId: "claude", conversationId: CONVERSATION }),
  };
  roster.beginRestore("a");
  roster.adoptDuring("a", () => roster.adopt([rowView("row-1", { backend: "claude", lifecycle: "starting", hasLiveProcess: false })]));
  roster.noteRestoreWaiting("a");
  const starting = roster.cards()[0];
  assert.ok(starting.kind === "session");
  assert.equal(starting.restoreWaiting, true);
  assert.equal(roster.endRestoreWaiting("a"), true);
  assert.equal(roster.endRestoreWaiting("a"), false, "the wait ends once");

  const settled = rowView("row-1", { backend: "claude", ...EXITED, claudeRestoreProblem: "interactive-session-open" });
  roster.adopt([settled]);
  const unproved = roster.cards()[0];
  assert.ok(unproved.kind === "unproved");
  assert.equal(unproved.reason, "Claude still reports this conversation open; it was not restarted.");
  assert.deepEqual(roster.recoveryFor(settled), { action: "retry", reason: unproved.reason });
  assert.equal(roster.recoveryChanged(), true);
  assert.equal(roster.recoveryChanged(), false, "the same recovery facts are announced once");

  roster.reopen("row-1")?.keepProblem("not reopened");
  proved = true;
  assert.deepEqual(roster.recoveryFor(settled), { action: "resume", reason: "not reopened" }, "a proved row that exited resumes");
  roster.adopt([rowView("row-1", { backend: "claude" })]);
  assert.equal(roster.recoveryFor(rowView("row-1", { backend: "claude" })), undefined);
  assert.deepEqual(roster.recoveryFor(settled), { action: "resume" }, "the proved live row cleared the old problem");
});

test("only slots without a row can be forgotten, and readers cannot write records back", () => {
  const { host, roster, stored } = makeRoster([saved("a"), saved("b")], {}, "b");
  host.listing = [rowView("row-1")];
  roster.adoptDuring("a", () => roster.adopt(host.listing));
  roster.refuseRestore("b", "missing");
  assert.equal(roster.forgetUnavailable("a"), false, "a slot with a row goes through the manager");
  assert.equal(roster.forgetUnavailable("unknown"), false);
  assert.deepEqual(stored(), ["a", "b"]);

  const card = roster.cards()[1];
  assert.ok(card.kind === "unavailable");
  assert.throws(() => { Object.assign(card.slot, { workspace: "/elsewhere" }); }, TypeError);
  assert.throws(() => { Object.assign(roster.reopen(unavailableRowId("b"))?.conversation() ?? {}, { sessionId: "other" }); }, TypeError);
  assert.equal(roster.savedIdentityOf("b"), "session-b");

  assert.equal(roster.projection().roster.activeSlotId, "b");
  host.displayed = "row-1";
  assert.equal(roster.projection().roster.activeSlotId, "a", "the displayed row names the active slot");
  host.displayed = undefined;
  assert.equal(roster.forgetUnavailable("b"), true);
  assert.equal(roster.projection().roster.activeSlotId, undefined);
});

test("inactive entries are ended or unrestored sessions that nothing is reopening", () => {
  const reopening = new Set<string>();
  const { host, roster } = makeRoster([saved("a"), saved("b"), saved("c")], { reopening: (itemId) => reopening.has(itemId) });
  host.listing = [rowView("row-1", EXITED)];
  roster.adoptDuring("a", () => roster.adopt(host.listing));
  roster.refuseRestore("b", "missing");
  const inactive = (): string[] => {
    const projection = roster.projection();
    return projection.roster.entries.flatMap((entry) =>
      projection.inactive.has(entry) && isLocalRosterEntry(entry) ? [entry.slotId] : []);
  };
  assert.deepEqual(inactive(), ["a", "b"], "a slot still awaiting its restore counts as active");
  reopening.add("row-1").add(unavailableRowId("b"));
  assert.deepEqual(inactive(), []);
});

test("a remembered Claude title never outlives the conversation it was verified for", () => {
  const { host, roster } = makeRoster();
  const view = rowView("row-1", { backend: "claude", label: sessionBackendDisplayLabel("claude") });
  let conversationId = CONVERSATION;
  let title: { conversationId: string; label: string } | undefined = { conversationId: CONVERSATION, label: "Fix the build" };
  host.reads = {
    hasProvedNativeConversation: () => true,
    readNativeConversationIdentity: () => ({ targetId: "claude", conversationId }),
    readVerifiedClaudeTitle: () => title,
  };
  const provider = view.label;
  roster.adopt([view]);
  title = undefined;
  roster.adopt([view]);
  assert.equal(roster.labelFor(view), "Fix the build", "a missing fresh title falls back to the verified one");
  conversationId = OTHER_CONVERSATION;
  assert.equal(roster.labelFor(view), provider, "the label is fenced even before the slot is reconciled");
  roster.adopt([view]);
  conversationId = CONVERSATION;
  roster.adopt([view]);
  assert.equal(roster.labelFor(view), provider, "returning to the conversation does not revive a forgotten title");
});

test("remote cards keep their place across reconnects and leave only on proof", () => {
  const roster = makeRoster([saved("a")]);
  const slotA = peerRow("row-a", "remote-a");
  const slotB = peerRow("row-b", "remote-b");
  assert.equal(roster.observe([peerHost("peer", "run-1", [slotA, slotB])]), true);
  assert.equal(roster.roster.reorder({ kind: "remote", hostId: "peer", hostRunId: "run-1", rowId: "row-b" },
    { kind: "remote", hostId: "peer", hostRunId: "run-1", rowId: "row-a" }, "before"), true);
  const order = ["a", "peer/remote-b", "peer/remote-a"];
  assert.deepEqual(roster.stored(), order);

  assert.equal(roster.observe([peerHost("peer", null, null, "never")]), false, "a lost host proves nothing");
  assert.equal(roster.observe(null), false);
  assert.equal(roster.observe([peerHost("peer", "run-2", [])]), false, "a restarted owner may still be restoring");
  assert.deepEqual(roster.stored(), order);

  // New runtime rows, same durable slots: same places.
  roster.observe([peerHost("peer", "run-2", [peerRow("row-c", "remote-a"), peerRow("row-d", "remote-b")])]);
  assert.deepEqual(roster.stored(), order);
  assert.deepEqual(roster.roster.order().map((key) => key.kind === "remote" ? key.rowId : key.id), ["row-d", "row-c"]);

  // Dropped within the run that listed it: gone.
  assert.equal(roster.observe([peerHost("peer", "run-2", [peerRow("row-c", "remote-a")])]), true);
  assert.deepEqual(roster.stored(), ["a", "peer/remote-a"]);

  // A later run that stays current long enough without it is proof too.
  roster.observe([peerHost("peer", "run-3", [])]);
  roster.host.now += REMOTE_ROSTER_SETTLE_MS - 1;
  assert.equal(roster.observe([peerHost("peer", "run-3", [])]), false);
  roster.host.now += 1;
  assert.equal(roster.observe([peerHost("peer", "run-3", [])]), true);
  assert.deepEqual(roster.stored(), ["a"]);
});

test("an interrupted run restarts its settle time, and a forgotten host releases only direct cards", () => {
  const roster = makeRoster([
    { kind: "remote", hostId: "peer", owner: { kind: "slot", id: "one" }, lastSeenDay: 1_000 },
    { kind: "remote", hostId: "peer", owner: { kind: "runtime", id: JSON.stringify(["run-0", "row"]) }, lastSeenDay: 1_000 },
    { kind: "remote", hostId: "routed-far", owner: { kind: "slot", id: "two" }, lastSeenDay: 1_000 },
  ]);
  assert.equal(roster.observe([peerHost("peer", "run-1", [])]), true, "an owner run that is over never lists its row again");
  assert.deepEqual(roster.stored(), ["peer/one", "routed-far/two"]);
  roster.host.now += REMOTE_ROSTER_SETTLE_MS - 1;
  roster.observe([peerHost("peer", "run-1", [], "stale")]);
  roster.observe([peerHost("peer", "run-1", [])]);
  roster.host.now += REMOTE_ROSTER_SETTLE_MS - 1;
  assert.equal(roster.observe([peerHost("peer", "run-1", [])]), false);
  assert.deepEqual(roster.stored(), ["peer/one", "routed-far/two"]);

  assert.equal(roster.observe([], [peerHost("peer", null, null, "never")]), false, "a saved host can still return");
  assert.equal(roster.observe([]), true);
  assert.deepEqual(roster.stored(), ["routed-far/two"], "a routed host may return through another one");
});

test("expiry waits each day, spares listed and undated cards, and needs a loaded snapshot", () => {
  const stale = (id: string, lastSeenDay?: number): StoredRosterEntry => ({
    kind: "remote", hostId: "peer", owner: { kind: "slot", id }, ...(lastSeenDay === undefined ? {} : { lastSeenDay }),
  });
  const old = 1_000 - REMOTE_PLACEMENT_EXPIRY_DAYS - 1;
  const { host, roster, stored } = makeRoster([stale("gone", old), stale("listed", old), stale("undated"), stale("edge", old + 1)]);
  roster.forgetExpiredPlacements();
  host.now += REMOTE_ROSTER_SETTLE_MS;
  host.snapshot = peers(null);
  roster.forgetExpiredPlacements();
  assert.equal(stored().length, 4, "nothing is known before destinations load");

  host.snapshot = peers([peerHost("peer", "run-1", [peerRow("row", "listed")], "stale")]);
  roster.forgetExpiredPlacements();
  host.now += REMOTE_ROSTER_SETTLE_MS - 1;
  roster.forgetExpiredPlacements();
  assert.equal(stored().length, 4, "paired hosts first get time to reconnect");
  host.now += 1;
  roster.forgetExpiredPlacements();
  assert.deepEqual(stored(), ["peer/listed", "peer/undated", "peer/edge"]);

  host.today += 1;
  roster.forgetExpiredPlacements();
  assert.deepEqual(stored(), ["peer/listed", "peer/undated", "peer/edge"], "a new day waits again");
  host.now += REMOTE_ROSTER_SETTLE_MS;
  roster.forgetExpiredPlacements();
  assert.deepEqual(stored(), ["peer/listed", "peer/undated"]);
});

test("the stored baseline is taken before undated cards start counting", () => {
  const roster = new RosterOwner({
    manager: () => undefined,
    peerSnapshot: () => undefined,
    displayedRow: () => undefined,
    reopening: () => false,
    clock: { now: () => 0, today: () => 1_000 },
  });
  const document = rosterOf([
    saved("b"),
    { kind: "remote", hostId: "peer", owner: { kind: "slot", id: "one" } },
    saved("a"),
  ]);
  let baseline = "";
  roster.hydrate(document, () => { baseline = JSON.stringify(roster.projection().roster); });
  assert.equal(baseline, JSON.stringify(document), "an unchanged roster is not rewritten");
  const dated = roster.projection().roster.entries[1];
  assert.ok(!isLocalRosterEntry(dated));
  assert.equal(dated.lastSeenDay, 1_000);
  assert.deepEqual(roster.slotIds(), ["b", "a"]);
});

test("a refused reorder leaves the order alone", () => {
  const { host, roster, stored, observe } = makeRoster();
  host.listing = [rowView("a"), rowView("b")];
  roster.adopt(host.listing);
  observe([peerHost("peer", "run-1", [peerRow("row-1", "same"), peerRow("row-2", "same"), peerRow("row-3", "single"), peerRow("row-4", "same")])]);
  const before = stored();
  const a = { kind: "local", id: "a" } as const;
  const b = { kind: "local", id: "b" } as const;
  const remote = (hostRunId: string, rowId: string) => ({ kind: "remote", hostId: "peer", hostRunId, rowId }) as const;
  assert.equal(roster.reorder(a, { kind: "local", id: "missing" }, "after"), false);
  assert.equal(roster.reorder(a, { kind: "local", id: unavailableRowId("b") }, "after"), false, "a running slot has no placeholder");
  assert.equal(roster.reorder(a, remote("run-1", "row-1"), "after"), false, "rows that claim one slot together are no target");
  assert.equal(roster.reorder(a, remote("run-1", "row-4"), "after"), false, "nor is the last of them");
  assert.equal(roster.reorder(a, remote("run-0", "row-3"), "after"), false, "a card of an earlier run is stale");
  assert.equal(roster.reorder(a, a, "after"), false);
  roster.retire("b");
  assert.equal(roster.reorder(b, a, "before"), false, "a removed row is stale before the next listing");
  assert.deepEqual(stored(), before);

  assert.equal(roster.reorder(a, remote("run-1", "row-3"), "after"), true);
  assert.deepEqual(stored(), ["b", "peer/same", "peer/single", "a"]);
});

test("automatic retry is offered only for the same unproved conversation nobody touched", () => {
  const { host, roster } = makeRoster([claudeSlot("a")]);
  let proved = false;
  let typed = false;
  host.reads = { hasProvedNativeConversation: () => proved, receivedUserInput: () => typed };
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "waiting" }, "not yet restored");
  roster.refuseRestore("a", "missing");
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "ready", itemId: unavailableRowId("a") });
  assert.deepEqual(roster.retryTarget("a", OTHER_CONVERSATION), { kind: "ended" });

  roster.beginRestore("a");
  host.listing = [rowView("row-1", { backend: "claude" })];
  roster.adoptDuring("a", () => roster.adopt(host.listing));
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "waiting" }, "the restored row still runs");
  host.listing = [rowView("row-1", { backend: "claude", ...EXITED })];
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "ready", itemId: "row-1" });
  typed = true;
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "ended" }, "the user may have closed it");
  typed = false;
  proved = true;
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "ended" });
  host.reads = { list: () => { throw new Error("unreadable"); } };
  assert.deepEqual(roster.retryTarget("a", CONVERSATION), { kind: "ended" });

  const twins = makeRoster([claudeSlot("a"), claudeSlot("b")]);
  twins.roster.refuseRestore("a", "missing");
  assert.deepEqual(twins.roster.retryTarget("a", CONVERSATION), { kind: "ended" }, "another slot may hold the same conversation");
});

test("the retry schedule keeps one attempt at a time until its slot ends, is cancelled, or expires", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const tick = (): void => { now += CLAUDE_RESTORE_WAIT_INTERVAL_MS; t.mock.timers.tick(CLAUDE_RESTORE_WAIT_INTERVAL_MS); };
  let target: RosterRetryTarget = { kind: "waiting" };
  let stopped = false;
  let asked = 0;
  const running = new Set<number>();
  const started: Array<{ itemId: string; deadline: number }> = [];
  const schedule = new RosterRetrySchedule({
    stopped: () => stopped,
    identityOf: (slotId) => slotId === "blank" ? undefined : CONVERSATION,
    target: () => { asked += 1; return target; },
    busy: (_itemId, previous) => previous !== undefined && running.has(previous),
    start: (itemId, deadline) => {
      started.push({ itemId, deadline });
      running.add(started.length);
      return started.length;
    },
  });
  schedule.schedule("blank");
  tick();
  assert.equal(asked, 0, "a slot with no exact conversation is never rechecked");

  const deadline = now + CLAUDE_RESTORE_WAIT_DEADLINE_MS;
  schedule.schedule("a");
  tick();
  assert.equal(started.length, 0);
  target = { kind: "ready", itemId: "row-1" };
  tick();
  tick();
  tick();
  assert.deepEqual(started, [{ itemId: "row-1", deadline }], "its own unfinished attempt is not repeated");
  running.clear();
  tick();
  assert.equal(started.length, 2, "a finished attempt allows the next one");
  assert.equal(started[1].deadline, deadline, "the deadline does not move");

  target = { kind: "ended" };
  tick();
  asked = 0;
  tick();
  assert.equal(asked, 0, "an ended slot has no timer left");

  target = { kind: "waiting" };
  schedule.schedule("a");
  schedule.cancel("a");
  schedule.cancel(undefined);
  tick();
  assert.equal(asked, 0);
  schedule.schedule("a");
  schedule.schedule("b");
  schedule.cancelAll();
  tick();
  assert.equal(asked, 0);

  schedule.schedule("a");
  while (now < deadline + CLAUDE_RESTORE_WAIT_DEADLINE_MS * 3) tick();
  assert.ok(asked > 0 && asked < CLAUDE_RESTORE_WAIT_DEADLINE_MS / CLAUDE_RESTORE_WAIT_INTERVAL_MS, "rechecks stop at the deadline");

  asked = 0;
  schedule.schedule("a");
  stopped = true;
  tick();
  stopped = false;
  tick();
  assert.equal(asked, 0, "shutdown ends the recheck for good");
});
