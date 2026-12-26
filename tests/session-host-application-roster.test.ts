import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applicationId,
  logApplicationEvent,
  observeApplicationEvents,
  type ObservedEvent,
} from "../src/session-host/application-events";
import { MAX_NATIVE_SESSION_NAME_LENGTH } from "../src/session-host/protocol";
import {
  MAX_ROSTER_ENTRIES,
  MAX_ROSTER_FILE_BYTES,
  ROSTER_STORE_VERSION,
  fitRosterToLimits,
  openHostState,
  rosterStorePath,
  sessionHostStateDir,
  type HostStateHandle,
  type RemoteRosterEntry,
  type RosterEntry,
  type StoredRoster,
  type StoredRosterEntry,
} from "../src/session-host/roster-store";

const HOST_ID = "private-host-id";
const TITLE = "\u{1F600}".repeat(MAX_NATIVE_SESSION_NAME_LENGTH);
/** What one title adds to the limit: its whole encoded field. */
const TITLE_BYTES = Buffer.byteLength(`,"claudeTitle":${JSON.stringify(TITLE)}`, "utf8");

const local = (index: number): RosterEntry =>
  ({ slotId: `private-slot-${index}`, sessionId: `private-conversation-${index}`, workspace: "/private/workspace", name: "Private name" });
const titled = (index: number): RosterEntry => ({
  slotId: `private-slot-${index}`,
  workspace: "/private/workspace",
  backend: "claude",
  nativeTargetId: "claude",
  nativeConversationId: `11111111-2222-4333-8444-${String(index).padStart(12, "0")}`,
  claudeTitle: TITLE,
});
const remote = (index: number, idLength = 300): RemoteRosterEntry =>
  ({ kind: "remote", hostId: "private-peer", owner: { kind: "slot", id: `${index}-`.padEnd(idLength, "x") } });
const rosterOf = (entries: readonly StoredRosterEntry[]): StoredRoster => ({ version: ROSTER_STORE_VERSION, entries });
const bytesOf = (roster: StoredRoster): number => Buffer.byteLength(`${JSON.stringify(roster)}\n`, "utf8");

/** Add remote placements after `locals` until the document is exactly `bytes` long. */
function rosterOfBytes(locals: readonly [RosterEntry, ...RosterEntry[]], bytes: number): StoredRoster {
  const entries: StoredRosterEntry[] = [...locals];
  const cost = (entry: StoredRosterEntry): number => Buffer.byteLength(`,${JSON.stringify(entry)}`, "utf8");
  let left = bytes - bytesOf(rosterOf(entries));
  while (left > 600) {
    const next = remote(entries.length);
    entries.push(next);
    left -= cost(next);
  }
  // The last placement's own id length takes up exactly what is left.
  entries.push(remote(entries.length, 300 + left - cost(remote(entries.length))));
  const roster = rosterOf(entries);
  assert.equal(bytesOf(roster), bytes, "the fixture has the exact size under test");
  return roster;
}

function observed(run: () => void): ObservedEvent[] {
  const events: ObservedEvent[] = [];
  const unsubscribe = observeApplicationEvents((event) => { events.push(event); });
  try { run(); } finally { unsubscribe(); }
  assert.equal(/private|workspace|\u{1F600}/iu.test(JSON.stringify(events)), false, "no roster text or raw id is recorded");
  return events;
}

/** The one save event, without its two clock readings, which are checked here. */
function saveEvent(run: () => void): Record<string, unknown> {
  const events = observed(run);
  assert.equal(events.length, 1, "one save records exactly one outcome");
  const { observedAt, durationMs, ...event } = events[0]!;
  assert.ok(Number.isSafeInteger(observedAt));
  assert.ok(durationMs !== undefined && durationMs >= 0);
  return event;
}

function withState(run: (state: HostStateHandle, agentDir: string) => void, prepare?: (agentDir: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-application-roster-")));
  try {
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    prepare?.(agentDir);
    const opened = openHostState({ agentDir, hostId: HOST_ID });
    assert.ok(opened.status === "opened");
    try { run(opened.state, agentDir); } finally { opened.state.release(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SAVE = { event: "roster.save", ownerId: applicationId(HOST_ID) };

test("a saved roster records its published size, limit, and entries, and saves the same without an observer", () => {
  withState((state, agentDir) => {
    const roster = rosterOf([local(0), titled(1), remote(0)]);
    const event = saveEvent(() => assert.equal(state.persist(roster), true));
    assert.deepEqual(event, { ...SAVE, level: "info", outcome: "succeeded", entries: 3,
      bytes: statSync(rosterStorePath(agentDir)).size, limitBytes: MAX_ROSTER_FILE_BYTES + TITLE_BYTES });
    assert.equal(event.bytes, bytesOf(roster));

    assert.equal(state.persist(rosterOf([local(0)])), true);
    assert.equal(readFileSync(rosterStorePath(agentDir), "utf8"), `${JSON.stringify(rosterOf([local(0)]))}\n`);
  });
});

test("a roster one byte over its limit records the attempted size and the limit with its Claude title credit", () => {
  withState((state, agentDir) => {
    for (const locals of [[local(0)], [titled(0), titled(1), local(2)]] as const) {
      const limitBytes = MAX_ROSTER_FILE_BYTES + TITLE_BYTES * locals.filter((entry: RosterEntry) => entry.claudeTitle !== undefined).length;
      const full = rosterOfBytes(locals, limitBytes);
      assert.deepEqual(saveEvent(() => assert.equal(state.persist(full), true)),
        { ...SAVE, level: "info", outcome: "succeeded", entries: full.entries.length, bytes: limitBytes, limitBytes });
      const saved = readFileSync(rosterStorePath(agentDir), "utf8");

      const over = rosterOfBytes(locals, limitBytes + 1);
      assert.deepEqual(saveEvent(() => assert.equal(state.persist(over), false)), { ...SAVE, level: "error",
        outcome: "rejected", reason: "byte-limit", entries: over.entries.length, bytes: limitBytes + 1, limitBytes });
      assert.equal(readFileSync(rosterStorePath(agentDir), "utf8"), saved, "the refused roster changed nothing");
    }
  });
});

test("an invalid roster, a blocked roster path, and a failed write are recorded as different save failures", () => {
  withState((state, agentDir) => {
    const invalid = rosterOf([local(0), local(0)]);
    assert.deepEqual(saveEvent(() => assert.equal(state.persist(invalid), false)),
      { ...SAVE, level: "error", outcome: "rejected", reason: "invalid", entries: 2 });
    assert.deepEqual(saveEvent(() => assert.equal(state.persist(undefined as unknown as StoredRoster), false)),
      { ...SAVE, level: "error", outcome: "rejected", reason: "invalid" });

    const roster = rosterOf([local(0)]);
    const attempt = { ...SAVE, level: "error", outcome: "failed", entries: 1, bytes: bytesOf(roster), limitBytes: MAX_ROSTER_FILE_BYTES };
    mkdirSync(rosterStorePath(agentDir));
    assert.deepEqual(saveEvent(() => assert.equal(state.persist(roster), false)), { ...attempt, reason: "storage" });

    rmSync(sessionHostStateDir(agentDir), { recursive: true });
    assert.deepEqual(saveEvent(() => assert.equal(state.persist(roster), false)), { ...attempt, reason: "write-failed" });
  });
});

test("a save skipped because the stored roster could not be read is recorded and leaves that file alone", () => {
  const damaged = "{ private damaged roster";
  withState((state, agentDir) => {
    assert.notEqual(state.problem, undefined);
    assert.deepEqual(saveEvent(() => assert.equal(state.persist(rosterOf([local(0)])), false)),
      { ...SAVE, level: "warn", outcome: "skipped", reason: "unavailable" });
    assert.equal(readFileSync(rosterStorePath(agentDir), "utf8"), damaged);
  }, (agentDir) => {
    mkdirSync(sessionHostStateDir(agentDir), { mode: 0o700 });
    writeFileSync(rosterStorePath(agentDir), damaged, { mode: 0o600 });
  });
});

test("fitting a roster describes omissions without logging them, and says nothing when everything fits", () => {
  const events = observed(() => {
    const limitBytes = MAX_ROSTER_FILE_BYTES + TITLE_BYTES;
    const full = rosterOfBytes([titled(0)], limitBytes);
    const fits = fitRosterToLimits(full, new Set());
    assert.equal(fits.roster, full);
    assert.equal("diagnostics" in fits, false);

    const over = rosterOfBytes([titled(0)], limitBytes + 1);
    const bytesFit = fitRosterToLimits(over, new Set());
    assert.deepEqual(bytesFit.omitted, { inactive: 0, active: 1 });
    assert.deepEqual(bytesFit.diagnostics, { event: "roster.fit", level: "warn", outcome: "partial", reason: "byte-limit",
      bytes: limitBytes + 1, limitBytes, entries: over.entries.length, count: 1, limitEntries: MAX_ROSTER_ENTRIES, omitted: 1 });

    const slots = rosterOf([...Array.from({ length: MAX_ROSTER_ENTRIES + 2 }, (_unused, index) => local(index)), remote(0)]);
    const slotsFit = fitRosterToLimits(slots, new Set([slots.entries[0]!]));
    assert.deepEqual(slotsFit.omitted, { inactive: 1, active: 1 });
    assert.deepEqual(slotsFit.diagnostics, { event: "roster.fit", level: "warn", outcome: "partial", reason: "entry-limit",
      bytes: bytesOf(slots), limitBytes: MAX_ROSTER_FILE_BYTES, entries: MAX_ROSTER_ENTRIES + 3,
      count: MAX_ROSTER_ENTRIES + 2, limitEntries: MAX_ROSTER_ENTRIES, omitted: 2 });

    // The fitted roster saves normally: an omission is not a failed save.
    withState((state) => {
      assert.deepEqual(saveEvent(() => assert.equal(state.persist(bytesFit.roster), true)), { ...SAVE, level: "info", outcome: "succeeded", entries: over.entries.length - 1,
        bytes: bytesOf(bytesFit.roster), limitBytes });
    });
  });
  assert.deepEqual(events.map((event) => event.event), ["roster.save"], "only the save was logged");

  // The caller's log keeps every number and label.
  const { diagnostics } = fitRosterToLimits(rosterOfBytes([local(0)], MAX_ROSTER_FILE_BYTES + 1), new Set());
  const [logged] = observed(() => logApplicationEvent(diagnostics!));
  const { observedAt: _observedAt, ...record } = logged!;
  assert.deepEqual(record, diagnostics);
});
