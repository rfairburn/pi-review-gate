import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MAX_NATIVE_SESSION_NAME_LENGTH } from "../src/session-host/protocol";
import {
  MAX_ROSTER_ENTRIES,
  MAX_ROSTER_FILE_BYTES,
  MAX_ROSTER_WORKSPACE_CHARS,
  ROSTER_STORE_VERSION,
  fitRosterToLimits,
  parseStoredRoster,
  readRosterStore,
  rosterStorePath,
  writeRosterStore,
  type RemoteRosterEntry,
  type RosterEntry,
  type StoredRoster,
  type StoredRosterEntry,
} from "../src/session-host/roster-store";

function withAgentDir(run: (agentDir: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-roster-limits-")));
  try {
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    run(agentDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const local = (slotId: string, workspace = "/ws"): RosterEntry => ({ slotId, sessionId: `conv-${slotId}`, workspace });
const remote = (index: number, idLength = 300): RemoteRosterEntry => ({
  kind: "remote",
  hostId: "host",
  owner: { kind: "slot", id: `${index}-`.padEnd(idLength, "x") },
});
const rosterOf = (entries: readonly StoredRosterEntry[], activeSlotId?: string): StoredRoster =>
  ({ version: ROSTER_STORE_VERSION, entries, ...(activeSlotId === undefined ? {} : { activeSlotId }) });
const bytesOf = (roster: StoredRoster): number => Buffer.byteLength(`${JSON.stringify(roster)}\n`, "utf8");

test("#1292 the roster holds every local slot at the longest workspace, and thousands of remote placements", () => {
  withAgentDir((agentDir) => {
    const locals = rosterOf(Array.from({ length: MAX_ROSTER_ENTRIES }, (_unused, index) =>
      local(`slot-${index}`, "\u754c".repeat(MAX_ROSTER_WORKSPACE_CHARS))));
    const remotes = rosterOf(Array.from({ length: 5_000 }, (_unused, index) => remote(index, 40)));
    for (const roster of [locals, remotes]) {
      assert.ok(bytesOf(roster) > 64 * 1024, "the previous 64 KiB limit refused this roster");
      assert.equal(fitRosterToLimits(roster, new Set()).roster, roster, "a roster that fits is unchanged");
      writeRosterStore(agentDir, roster);
      assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster });
    }
  });
});

test("#1292 a remote placement keeps the day it was last seen, and a malformed day refuses the document", () => {
  const dated = { ...remote(0), lastSeenDay: 20_000 };
  assert.deepEqual(parseStoredRoster(rosterOf([dated, remote(1)])), rosterOf([dated, remote(1)]));
  for (const lastSeenDay of [-1, 1.5, "20000", null, Number.MAX_VALUE]) {
    assert.equal(parseStoredRoster({ version: ROSTER_STORE_VERSION, entries: [{ ...remote(0), lastSeenDay }] }), undefined);
  }
});

test("#1292 a roster over the byte limit drops inactive entries first, from the bottom, and saves the rest in order", () => {
  withAgentDir((agentDir) => {
    const inactiveLocal = local("ended");
    const remotes = Array.from({ length: 4_000 }, (_unused, index) => remote(index));
    const entries = [inactiveLocal, ...remotes.slice(0, 2_000), local("running"), ...remotes.slice(2_000)];
    const roster = rosterOf(entries, "running");
    assert.ok(bytesOf(roster) > MAX_ROSTER_FILE_BYTES);
    assert.throws(() => writeRosterStore(agentDir, roster));

    // Enough inactive placements: only some of those go, lowest in the list first.
    const inactiveRemotes = remotes.slice(0, 2_000);
    const fit = fitRosterToLimits(roster, new Set<StoredRosterEntry>([inactiveLocal, ...inactiveRemotes]));
    assert.equal(fit.omitted.active, 0);
    assert.ok(fit.omitted.inactive > 0 && fit.omitted.inactive < inactiveRemotes.length);
    const dropped = new Set<StoredRosterEntry>(inactiveRemotes.slice(-fit.omitted.inactive));
    assert.deepEqual(fit.roster, rosterOf(entries.filter((entry) => !dropped.has(entry)), "running"));
    writeRosterStore(agentDir, fit.roster);
    assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster: fit.roster });
    assert.equal(statSync(rosterStorePath(agentDir)).size, bytesOf(fit.roster));
    const last = inactiveRemotes[inactiveRemotes.length - fit.omitted.inactive]!;
    const oneMore = rosterOf(entries.filter((entry) => entry === last || !dropped.has(entry)), "running");
    assert.ok(bytesOf(oneMore) > MAX_ROSTER_FILE_BYTES, "nothing more than needed is dropped");

    // Too few: every inactive entry goes, then active placements, never the running session.
    const few = fitRosterToLimits(roster, new Set<StoredRosterEntry>([inactiveLocal, remotes[5]!]));
    assert.equal(few.omitted.inactive, 2);
    assert.ok(few.omitted.active > 0);
    assert.equal(few.roster.activeSlotId, "running");
    const kept = new Set(few.roster.entries);
    assert.equal(kept.has(inactiveLocal) || kept.has(remotes[5]!), false);
    assert.equal(kept.has(entries[2_001]!), true);
    writeRosterStore(agentDir, few.roster);
  });
});

test("#1292 a roster over the local-slot limit drops ended sessions before running ones and never a remote placement", () => {
  const entries = Array.from({ length: MAX_ROSTER_ENTRIES + 2 }, (_unused, index) => local(`slot-${index}`));
  const roster = rosterOf([remote(0), ...entries, remote(1)], "slot-3");
  const names = (fit: { readonly roster: StoredRoster }) => fit.roster.entries.map((entry) => entry.kind === "remote" ? "remote" : entry.slotId);
  const without = (...omitted: string[]) =>
    ["remote", ...entries.map((entry) => entry.slotId).filter((slotId) => !omitted.includes(slotId)), "remote"];

  const ended = fitRosterToLimits(roster, new Set<StoredRosterEntry>([roster.entries[0]!, entries[3]!, entries[1]!, entries[2]!]));
  assert.deepEqual(names(ended), without("slot-2", "slot-3"));
  assert.deepEqual([ended.omitted.inactive, ended.omitted.active], [2, 0]);
  assert.equal(ended.roster.activeSlotId, undefined, "an omitted slot is not named as the active one");

  const running = fitRosterToLimits(roster, new Set<StoredRosterEntry>([entries[1]!]));
  assert.deepEqual(names(running), without("slot-1", `slot-${MAX_ROSTER_ENTRIES + 1}`));
  assert.deepEqual([running.omitted.inactive, running.omitted.active], [1, 1]);
  assert.equal(running.roster.activeSlotId, "slot-3");

  // Over both limits, the sessions that have to go anyway free their bytes first.
  const large = Array.from({ length: MAX_ROSTER_ENTRIES + 2 }, (_unused, index) => local(`slot-${index}`, "w".repeat(MAX_ROSTER_WORKSPACE_CHARS)));
  const placements = Array.from({ length: 2_130 }, (_unused, index) => remote(index));
  const both = rosterOf([...large, ...placements]);
  assert.ok(bytesOf(both) > MAX_ROSTER_FILE_BYTES);
  assert.deepEqual(fitRosterToLimits(both, new Set()).omitted, { inactive: 0, active: 2 });
});

test("#1292 Claude titles never push other entries out of a roster that fits without them", () => {
  const titled = Array.from({ length: MAX_ROSTER_ENTRIES }, (_unused, index): RosterEntry => ({
    slotId: `slot-${index}`,
    workspace: "/ws",
    backend: "claude",
    nativeTargetId: "claude",
    nativeConversationId: `11111111-2222-4333-8444-${String(index).padStart(12, "0")}`,
    claudeTitle: "\u{1F600}".repeat(MAX_NATIVE_SESSION_NAME_LENGTH),
  }));
  const remotes = Array.from({ length: 2_800 }, (_unused, index) => remote(index));
  const roster = rosterOf([...titled, ...remotes]);
  assert.ok(bytesOf(roster) > MAX_ROSTER_FILE_BYTES);
  assert.equal(fitRosterToLimits(roster, new Set(roster.entries)).roster, roster);
});
