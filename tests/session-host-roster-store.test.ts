import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync as appendFileSyncImpl, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import test from "node:test";

import { piAgentDir } from "../src/config-path";
import { MAX_NATIVE_DISPLAY_NAME_CHARS } from "../src/session-host/session-backend";
import { MAX_NATIVE_SESSION_NAME_LENGTH } from "../src/session-host/protocol";
import {
  HOST_COORDINATION_FILENAME,
  HOST_OWNERSHIP_FILENAME,
  HOST_STATE_DIRNAME,
  MAX_ROSTER_ENTRIES,
  MAX_ROSTER_FILE_BYTES,
  ROSTER_FILENAME,
  ROSTER_STORE_LEGACY_VERSION,
  ROSTER_STORE_VERSION,
  hostOwnershipPath,
  isLocalRosterEntry,
  isValidRosterName,
  openHostState,
  parseStoredRoster,
  readRosterStore,
  rosterStorePath,
  sessionHostStateDir,
  writeRosterStore,
  type RosterEntry,
  type StoredRoster,
} from "../src/session-host/roster-store";

/**
 * Focused hermetic tests for the global session-host roster store (#331, and
 * the single mixed local/remote ordered sequence of #477). Every fixture root is
 * created fresh under an owned temporary root outside the checkout, and every
 * store path is verified before removal; nothing here touches a real user Pi
 * agent directory.
 */

const SCRATCH_ROOT = join(realpathSync(tmpdir()), "prg-session-host-roster-store-tests");

function appendFileSync(path: string, text: string): void {
  appendFileSyncImpl(path, text);
}

async function waitForLog(log: string, needle: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(log) && readFileSync(log, "utf8").includes(needle)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${needle} in ${log}`);
}

function makeRoot(prefix: string): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  return realpathSync(mkdtempSync(join(SCRATCH_ROOT, `${prefix}-`)));
}

function rosterOf(entries: { slotId: string; sessionId: string; workspace: string; name?: string }[]): StoredRoster {
  return {
    version: ROSTER_STORE_VERSION,
    entries: entries.map((entry) => ({
      slotId: entry.slotId,
      sessionId: entry.sessionId,
      workspace: entry.workspace,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
    })),
  };
}

test("the store lives under the canonical Pi agent directory resolved from PI_CODING_AGENT_DIR, not the launch cwd", () => {
  const override = join(tmpdir(), "prg-agent-override");
  const agentDir = piAgentDir({ PI_CODING_AGENT_DIR: override });
  assert.equal(agentDir, override);
  assert.equal(sessionHostStateDir(agentDir), join(override, HOST_STATE_DIRNAME));
  assert.equal(rosterStorePath(agentDir), join(override, HOST_STATE_DIRNAME, ROSTER_FILENAME));
  assert.equal(hostOwnershipPath(agentDir), join(override, HOST_STATE_DIRNAME, HOST_OWNERSHIP_FILENAME));
  // The default (no override) is Pi's ordinary agent directory, never the cwd.
  const fallback = piAgentDir({ HOME: "/synthetic-home" }, { homeDir: "/synthetic-home", platform: "linux" });
  assert.equal(fallback, posix.join("/synthetic-home", ".pi", "agent"));
  assert.notEqual(rosterStorePath(fallback).startsWith(process.cwd()), true);
});

test("parseStoredRoster accepts a bounded ordered roster and refuses every malformed variant", () => {
  const valid = {
    version: ROSTER_STORE_VERSION,
    entries: [
      { slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a", name: "Alpha", persistence: "saved" },
      { slotId: "slot-b", sessionId: "conv-b", workspace: "/ws/b" },
    ],
    activeSlotId: "slot-b",
  };
  assert.deepEqual(parseStoredRoster(valid), valid);

  const rejected: unknown[] = [
    null,
    [],
    { ...valid, version: 999 },
    { ...valid, entries: "not-an-array" },
    { ...valid, entries: [{ slotId: "slot-a", sessionId: "", workspace: "/ws/a" }] },
    { ...valid, entries: [{ slotId: "slot-a", sessionId: "conv-a", workspace: "" }] },
    { ...valid, entries: [{ slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a", persistence: "maybe" }] },
    { ...valid, entries: [{ slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a" }, { slotId: "slot-a", sessionId: "conv-b", workspace: "/ws/b" }] },
    { ...valid, activeSlotId: "slot-missing" },
    { ...valid, entries: Array.from({ length: MAX_ROSTER_ENTRIES + 1 }, (_unused, index) => ({ slotId: `slot-${index}`, sessionId: `conv-${index}`, workspace: "/ws" })) },
  ];
  for (const value of rejected) {
    assert.equal(parseStoredRoster(value), undefined, JSON.stringify(value)?.slice(0, 120));
  }
});

test("roster publication is atomic and a missing roster is honestly absent", () => {
  const root = makeRoot("round-trip");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    assert.deepEqual(readRosterStore(agentDir), { status: "absent" });
    const roster = rosterOf([
      { slotId: "slot-a", sessionId: "conv-a", workspace: join(root, "ws-a"), name: "Alpha" },
    ]);
    writeRosterStore(agentDir, roster);
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    assert.deepEqual(read.status === "loaded" ? read.roster : undefined, roster);
    const written = readFileSync(rosterStorePath(agentDir), "utf8");
    assert.ok(written.endsWith("\n"));
    assert.equal(written, `${JSON.stringify(roster)}\n`);
    // Atomic publication leaves no owned temporary files behind.
    const stateFiles = readdirSync(sessionHostStateDir(agentDir));
    assert.deepEqual(stateFiles.sort(), [ROSTER_FILENAME]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed, oversized, unsafe, and non-regular rosters are reported truthfully and never overwritten", () => {
  const root = makeRoot("unsafe");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const stateDir = join(agentDir, HOST_STATE_DIRNAME);
  mkdirSync(stateDir);
  const path = rosterStorePath(agentDir);
  try {
    writeFileSync(path, "{not json", "utf8");
    const malformed = readRosterStore(agentDir);
    assert.equal(malformed.status, "unavailable");
    assert.match(malformed.status === "unavailable" ? malformed.reason : "", /left untouched/);

    const opened = openHostState({ agentDir, hostId: "host-1" });
    assert.equal(opened.status, "opened");
    if (opened.status !== "opened") return;
    // A damaged store disables persistence: the bytes are never overwritten.
    assert.ok(opened.state.problem);
    assert.equal(opened.state.roster, undefined);
    assert.equal(opened.state.persist(rosterOf([{ slotId: "slot-a", sessionId: "conv-a", workspace: root }])), false);
    assert.equal(readFileSync(path, "utf8"), "{not json");
    assert.equal(opened.state.release(), true);

    writeFileSync(path, JSON.stringify({ version: ROSTER_STORE_VERSION, entries: [], padding: "x".repeat(MAX_ROSTER_FILE_BYTES) }), "utf8");
    const oversized = readRosterStore(agentDir);
    assert.equal(oversized.status, "unavailable");
    assert.match(oversized.status === "unavailable" ? oversized.reason : "", /exceeds/);

    rmSync(path, { force: true });
    try {
      symlinkSync(join(root, "elsewhere.json"), path);
    } catch {
      return; // platforms without symlink support are covered by the other cases
    }
    const symlinked = readRosterStore(agentDir);
    assert.equal(symlinked.status, "unavailable");
    assert.equal(lstatSync(path).isSymbolicLink(), true, "the symlinked entry is preserved, never followed or removed");
    // Publication never silently replaces a foreign/special entry either.
    assert.throws(() => writeRosterStore(agentDir, rosterOf([{ slotId: "slot-a", sessionId: "conv-a", workspace: root }])));
    assert.equal(lstatSync(path).isSymbolicLink(), true, "a refused publication leaves the foreign entry untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("exclusive ownership refuses a second host, never steals a foreign record, and is released only by its own holder", () => {
  const root = makeRoot("ownership");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const first = openHostState({ agentDir, hostId: "host-1" });
    assert.equal(first.status, "opened");
    if (first.status !== "opened") return;

    const second = openHostState({ agentDir, hostId: "host-2" });
    assert.equal(second.status, "refused");
    assert.match(second.status === "refused" ? second.message : "", /another session host already owns/);
    assert.match(second.status === "refused" ? second.message : "", new RegExp(HOST_OWNERSHIP_FILENAME));

    // A foreign record is never removed by a different host id.
    const foreign = { version: 1, hostId: "host-foreign", pid: 1, agentDir, startedAt: "2025-01-01T00:00:00.000Z" };
    writeFileSync(hostOwnershipPath(agentDir), `${JSON.stringify(foreign)}\n`, "utf8");
    assert.equal(first.state.release(), false);
    assert.equal(JSON.parse(readFileSync(hostOwnershipPath(agentDir), "utf8")).hostId, "host-foreign");

    // Restore our own record and release it; the next host may then acquire it.
    writeFileSync(hostOwnershipPath(agentDir), `${JSON.stringify({ version: 1, hostId: "host-1" })}\n`, "utf8");
    assert.equal(first.state.release(), true);
    assert.equal(first.state.release(), true, "release is idempotent for this holder");
    assert.equal(existsSync(hostOwnershipPath(agentDir)), false);
    const third = openHostState({ agentDir, hostId: "host-3" });
    assert.equal(third.status, "opened");
    if (third.status === "opened") assert.equal(third.state.release(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ownership refuses a non-existent, non-directory, or symlinked agent/state directory", () => {
  const root = makeRoot("refusal");
  try {
    const missing = openHostState({ agentDir: join(root, "missing"), hostId: "host-1" });
    assert.equal(missing.status, "refused");

    const fileAgent = join(root, "not-a-directory");
    writeFileSync(fileAgent, "not a directory", "utf8");
    const fileRefusal = openHostState({ agentDir: fileAgent, hostId: "host-1" });
    assert.equal(fileRefusal.status, "refused");

    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    try {
      symlinkSync(join(root, "elsewhere"), join(agentDir, HOST_STATE_DIRNAME));
    } catch {
      return;
    }
    const symlinkedState = openHostState({ agentDir, hostId: "host-1" });
    assert.equal(symlinkedState.status, "refused");
    assert.match(symlinkedState.status === "refused" ? symlinkedState.message : "", /not a real directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Run one bounded child process; a blocking regression trips the timeout instead of hanging the suite. */
function runBoundedChild(script: string): { timedOut: boolean; stdout: string } {
  const modulePath = join(process.cwd(), "dist-test", "src", "session-host", "roster-store.js");
  const result = spawnSync(process.execPath, ["-e", script.replaceAll("__STORE__", JSON.stringify(modulePath))], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return {
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || result.signal === "SIGTERM",
    stdout: result.stdout ?? "",
  };
}

/** Create a named pipe; platforms without mkfifo are covered by the other unsafe-entry cases. */
/** Windows has no FIFO files, and Git's mkfifo only pretends to make one. A
 * folder is what can stand at a record's pathname there without being a file. */
const WINDOWS = process.platform === "win32";

function makeFifo(path: string): boolean {
  if (WINDOWS) { mkdirSync(path); return true; }
  return spawnSync("mkfifo", [path], { encoding: "utf8", timeout: 10_000 }).status === 0;
}

test("a FIFO roster or ownership record is refused promptly instead of blocking the host", async (t) => {
  const root = makeRoot("fifo");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  mkdirSync(sessionHostStateDir(agentDir), { recursive: true });
  try {
    if (!makeFifo(rosterStorePath(agentDir))) {
      t.skip("mkfifo is unavailable on this platform");
      return;
    }
    const isKept = () => { const entry = lstatSync(rosterStorePath(agentDir)); return WINDOWS ? entry.isDirectory() : entry.isFIFO(); };
    assert.equal(isKept(), true);
    const roster = runBoundedChild(`
      const { readRosterStore } = require(__STORE__);
      process.stdout.write(JSON.stringify(readRosterStore(${JSON.stringify(agentDir)})));
    `);
    assert.equal(roster.timedOut, false, "reading a FIFO roster must never block startup");
    const result = JSON.parse(roster.stdout) as { status: string; reason?: string };
    assert.equal(result.status, "unavailable");
    assert.match(result.reason ?? "", /not a regular file/);
    assert.equal(isKept(), true, "the FIFO is preserved, never opened or removed");

    // The ownership record is read with the same never-blocking rule: a host
    // whose own record was replaced by a FIFO reports an unconfirmed release.
    const ownershipRoot = join(root, "ownership-agent");
    mkdirSync(ownershipRoot);
    const released = runBoundedChild(`
      const fs = require("node:fs");
      const { spawnSync } = require("node:child_process");
      const store = require(__STORE__);
      const agentDir = ${JSON.stringify(ownershipRoot)};
      const opened = store.openHostState({ agentDir, hostId: "host-fifo" });
      if (opened.status !== "opened") { process.stdout.write("open-refused"); process.exit(0); }
      const path = store.hostOwnershipPath(agentDir);
      fs.unlinkSync(path);
      if (process.platform === "win32") fs.mkdirSync(path);
      else spawnSync("mkfifo", [path]);
      process.stdout.write(JSON.stringify({ released: opened.state.release() }));
    `);
    assert.equal(released.timedOut, false, "releasing ownership must never block on a replaced record");
    assert.deepEqual(JSON.parse(released.stdout), { released: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the ownership refusal never advises deleting the record from liveness alone", () => {
  const root = makeRoot("advice");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const first = openHostState({ agentDir, hostId: "host-1" });
    assert.equal(first.status, "opened");
    const second = openHostState({ agentDir, hostId: "host-2" });
    assert.equal(second.status, "refused");
    const message = second.status === "refused" ? second.message : "";
    assert.doesNotMatch(message, /no longer running/, "liveness alone never authorizes deleting the record");
    assert.match(message, /established that none of its owned sessions are still running/);
    assert.match(message, new RegExp(HOST_OWNERSHIP_FILENAME));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty-identity and same-pid-wrong-birth coordination records are never honored", async () => {
  const identityOf = (pid: number): string => (require(join(process.cwd(), "scripts", "managed-generations.cjs")) as {
    coordinationInternals: { ownerStartIdentity(pid: number): string };
  }).coordinationInternals.ownerStartIdentity(pid);
  const ownIdentity = identityOf(process.pid);
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    // (a) A live foreign pid with no birth identity is stale metadata.
    const first = makeRoot("coordination-empty-identity");
    const firstAgent = join(first, "agent");
    mkdirSync(join(firstAgent, HOST_STATE_DIRNAME), { recursive: true });
    try {
      writeFileSync(join(firstAgent, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME), `${holder.pid}\n\n`);
      const started = Date.now();
      const opened = openHostState({ agentDir: firstAgent, hostId: "empty-identity-host" });
      assert.equal(opened.status, "opened", "an empty-identity record never gates ownership");
      assert.ok(Date.now() - started < 10_000, "the stale record was reclaimed instead of waited for");
      if (opened.status === "opened") assert.equal(opened.state.release(), true);
    } finally {
      rmSync(first, { recursive: true, force: true });
    }

    // (b) A record naming this very pid with a wrong birth identity is not self-adoption.
    const second = makeRoot("coordination-wrong-birth");
    const secondAgent = join(second, "agent");
    mkdirSync(join(secondAgent, HOST_STATE_DIRNAME), { recursive: true });
    try {
      const path = join(secondAgent, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
      writeFileSync(path, `${process.pid}\nlinux:stale-birth:1\n`);
      const opened = openHostState({ agentDir: secondAgent, hostId: "wrong-birth-host" });
      assert.equal(opened.status, "opened", "a same-pid wrong-birth record never blocks ownership");
      assert.equal(existsSync(hostOwnershipPath(secondAgent)), true);
      if (opened.status === "opened") assert.equal(opened.state.release(), true);
      assert.equal(existsSync(path), false, "no coordination entry is left behind");
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
    assert.ok(ownIdentity.length > 0, "this platform reports a birth identity");
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a launcher-held coordination entry is taken over and handed back when ownership is claimed", () => {
  const root = makeRoot("coordination-handoff");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
  try {
    const path = join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
    // The launcher's coordinated selection/preparation handoff: this same process
    // holds the entry when the host claims ownership.
    const ownIdentity = (require(join(process.cwd(), "scripts", "managed-generations.cjs")) as {
      coordinationInternals: { ownerStartIdentity(pid: number): string };
    }).coordinationInternals.ownerStartIdentity(process.pid);
    writeFileSync(path, `${process.pid}\n${ownIdentity}\n`);
    const opened = openHostState({ agentDir, hostId: "handoff-host" });
    assert.equal(opened.status, "opened", "ownership is claimed inside the existing hold");
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true);
    assert.equal(existsSync(path), false,
      "the launcher-held coordination entry is handed back once ownership exists");
    if (opened.status === "opened") assert.equal(opened.state.release(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reused pid with a mismatched start identity is stale metadata, not a permanent ownership gate", () => {
  const root = makeRoot("coordination-reused-pid");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
  try {
    const path = join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
    // A live but unrelated process recorded with a start identity that is not its
    // own is exactly the abandoned-record-with-reused-pid case.
    writeFileSync(path, `${process.pid}\nSat Jan  1 00:00:00 2000\n`);
    const started = Date.now();
    const opened = openHostState({ agentDir, hostId: "reused-pid-host" });
    assert.equal(opened.status, "opened", "reused pid metadata never gates ownership");
    assert.ok(Date.now() - started < 10_000, "the stale record was reclaimed instead of being waited for");
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true);
    if (opened.status === "opened") assert.equal(opened.state.release(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a valid supplementary-Unicode native name never blocks roster publication or later removals", () => {
  const root = makeRoot("unicode");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const emojiName = "\u{1F600}".repeat(200);
    assert.equal(isValidRosterName(emojiName), true, "200 emoji are a valid 200-codepoint native display name");
    assert.equal(isValidRosterName("\u{1F600}".repeat(300)), false, "beyond the native codepoint bound is refused");
    const roster: StoredRoster = {
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "slot-a", sessionId: "conv-a", workspace: join(root, "ws"), name: emojiName }],
      activeSlotId: "slot-a",
    };
    writeRosterStore(agentDir, roster);
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    assert.deepEqual(read.status === "loaded" ? read.roster : undefined, roster);
    // A later explicit removal is still publishable after a Unicode name.
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [] });
    const removed = readRosterStore(agentDir);
    assert.equal(removed.status, "loaded");
    assert.deepEqual(removed.status === "loaded" ? removed.roster.entries : undefined, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an identity-unavailable slot round-trips without inventing a session id or workspace", () => {
  const root = makeRoot("identity-unavailable");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const roster: StoredRoster = {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-a" },
        { slotId: "slot-b", workspace: join(root, "ws-b") },
      ],
    };
    writeRosterStore(agentDir, roster);
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    assert.deepEqual(read.status === "loaded" ? read.roster : undefined, roster);
    assert.equal(parseStoredRoster({ ...roster, entries: [{ slotId: "slot-a", sessionId: "" }] }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * #385 coordination boundary: ownership acquisition and destructive cache
 * reclamation take one canonical per-agent entry
 * (`session-host/host-coordination.lock`). A stale/malformed entry is reclaimed
 * like a stale admission lock, a busy live owner never permanently gates
 * startup, and ownership is claimed only when the launcher's prepared artifacts
 * still exist. These are the host half of the deterministic race regressions;
 * the producer half lives in managed-generations.test.ts and
 * session-host-entrypoints.test.ts.
 */
test("the coordination entry is reclaimed when stale or malformed and never gates ownership", () => {
  const coordinate = (agentDir: string) => join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
  for (const shape of ["dead-pid", "empty", "malformed", "directory", "oversized"] as const) {
    const root = makeRoot(`coordination-${shape}`);
    const agentDir = join(root, "agent");
    mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
    try {
      const path = coordinate(agentDir);
      if (shape === "dead-pid") writeFileSync(path, "999999999\n");
      else if (shape === "empty") writeFileSync(path, "");
      else if (shape === "malformed") writeFileSync(path, "not-a-pid\n");
      else if (shape === "directory") mkdirSync(path);
      else writeFileSync(path, `${"x".repeat(200)}`);
      const opened = openHostState({ agentDir, hostId: `host-${shape}` });
      assert.equal(opened.status, "opened", `${shape}: stale coordination metadata never refuses a start`);
      if (opened.status !== "opened") continue;
      assert.equal(existsSync(path), false, `${shape}: the stale artifact itself is gone, not left as a permanent gate`);
      assert.equal(opened.state.release(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("ownership is not claimed while a live coordination holder is inside its destructive pass", async () => {
  const root = makeRoot("coordination-live-hold");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
  const log = join(root, "order.log");
  writeFileSync(log, "");
  const releaseFile = join(root, "release");
  const lockPath = join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
  const rosterStorePath = join(process.cwd(), "dist-test", "src", "session-host", "roster-store.js");
  const append = (line: string) => appendFileSync(log, `${line}\n`);
  // A real live holder owns the coordination entry for longer than the previous
  // short acquisition bypass, exactly like a producer inside a destructive pass.
  const holderScript = join(root, "holder.cjs");
  writeFileSync(holderScript, [
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const agentDir = process.argv[2];`,
    `const log = process.argv[3];`,
    `const releaseFile = process.argv[4];`,
    `const append = (line) => fs.appendFileSync(log, line + "\\n");`,
    `const stateDir = path.join(agentDir, "session-host");`,
    `const lock = path.join(stateDir, "host-coordination.lock");`,
    // A genuine holder publishes its complete record with its own targeted
    // single-pid start identity.
    `const identity = require(${JSON.stringify(join(process.cwd(), "scripts", "managed-generations.cjs"))}).coordinationInternals.ownerStartIdentity(process.pid);`,
    `fs.writeFileSync(lock, String(process.pid) + "\\n" + identity + "\\n", { mode: 0o600 });`,
    `append("HOLDING");`,
    `const holdUntil = Date.now() + 3000;`,
    `while (Date.now() < holdUntil) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`,
    `append("HOLDER-CHECKED:ownership=" + fs.existsSync(path.join(stateDir, "host-ownership.json")));`,
    `const deadline = Date.now() + 60000;`,
    `while (!fs.existsSync(releaseFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`,
    `fs.unlinkSync(lock);`,
    `append("HOLDER-RELEASED");`,
    ``,
  ].join("\n"), "utf8");
  const hostScript = join(root, "host.cjs");
  writeFileSync(hostScript, [
    `const fs = require("node:fs");`,
    `const { openHostState } = require(${JSON.stringify(rosterStorePath)});`,
    `const agentDir = process.argv[2];`,
    `const log = process.argv[3];`,
    `const append = (line) => fs.appendFileSync(log, line + "\\n");`,
    `append("ACQUIRE-START");`,
    `const opened = openHostState({ agentDir, hostId: "live-hold-host" });`,
    `append("ACQUIRED:" + opened.status);`,
    `if (opened.status !== "opened") process.exit(2);`,
    `append("RELEASE:" + opened.state.release());`,
    ``,
  ].join("\n"), "utf8");
  try {
    const holder = spawn(process.execPath, [holderScript, agentDir, log, releaseFile], { stdio: ["ignore", "ignore", "inherit"] });
    await waitForLog(log, "HOLDING");
    assert.equal(existsSync(lockPath), true, "the live holder owns the coordination entry");
    const host = spawn(process.execPath, [hostScript, agentDir, log], { stdio: ["ignore", "ignore", "inherit"] });
    try {
      await waitForLog(log, "ACQUIRE-START");
      // The host has reached acquisition and the holder is still inside its
      // bounded hold: ownership is not claimed behind the holder's back.
      await waitForLog(log, "HOLDER-CHECKED");
      const ordered = readFileSync(log, "utf8").trim().split("\n");
      assert.ok(ordered.includes("HOLDER-CHECKED:ownership=false"),
        `ownership was not claimed while a live destructive holder was active: ${ordered.join(" | ")}`);
      assert.equal(ordered.includes("ACQUIRED:opened"), false, "acquisition waits for the live holder");
      assert.equal(existsSync(join(agentDir, HOST_STATE_DIRNAME, HOST_OWNERSHIP_FILENAME)), false);
      writeFileSync(releaseFile, "release");
      await waitForLog(log, "HOLDER-RELEASED");
      await waitForLog(log, "ACQUIRED:opened");
      await waitForLog(log, "RELEASE:");
      const final = readFileSync(log, "utf8").trim().split("\n");
      assert.ok(final.indexOf("ACQUIRE-START") < final.indexOf("HOLDER-RELEASED"), "the host waited for the holder");
      assert.ok(final.indexOf("HOLDER-RELEASED") < final.indexOf("ACQUIRED:opened"),
        `ownership is only claimed after the destructive section settles: ${final.join(" | ")}`);
      assert.ok(final.includes("RELEASE:true"), "the host releases only its own record");
      assert.equal(existsSync(lockPath), false, "no coordination entry is left behind");
      assert.equal(existsSync(join(agentDir, HOST_STATE_DIRNAME, HOST_OWNERSHIP_FILENAME)), false);
    } finally {
      writeFileSync(releaseFile, "release");
      host.kill("SIGKILL");
      holder.kill("SIGKILL");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed coordination shape is reclaimed and never becomes an ownership gate", () => {
  const root = makeRoot("coordination-malformed-owner");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
  try {
    const path = join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
    const target = join(root, "foreign-target");
    writeFileSync(target, "foreign content");
    try {
      symlinkSync(target, path);
    } catch {
      return; // platforms without symlink support are covered elsewhere
    }
    const opened = openHostState({ agentDir, hostId: "malformed-owner-host" });
    assert.equal(opened.status, "opened", "malformed metadata never gates ownership");
    assert.equal(readFileSync(target, "utf8"), "foreign content", "the link target is never read, followed, or removed");
    assert.equal(existsSync(path), false, "the malformed entry itself was reclaimed, not left behind");
    if (opened.status === "opened") assert.equal(opened.state.release(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a dead coordination owner is reclaimed so ownership is never gated by stale metadata", () => {
  const root = makeRoot("coordination-dead-owner");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, HOST_STATE_DIRNAME), { recursive: true });
  try {
    const path = join(agentDir, HOST_STATE_DIRNAME, HOST_COORDINATION_FILENAME);
    writeFileSync(path, "999999999\n");
    const opened = openHostState({ agentDir, hostId: "dead-owner-host" });
    assert.equal(opened.status, "opened", "a dead owner never blocks ownership");
    assert.equal(existsSync(path), false, "the dead owner's entry is reclaimed");
    if (opened.status === "opened") assert.equal(opened.state.release(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- #477: one ordered local/remote sequence, and the one-time v1 reading. ---

const MIXED_DOCUMENT = {
  version: ROSTER_STORE_VERSION,
  entries: [
    { kind: "remote", hostId: "host-one", owner: { kind: "slot", id: "owner-slot-b" } },
    { slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a", name: "Alpha", persistence: "saved" },
    { slotId: "slot-c" },
    { kind: "remote", hostId: "host-two", owner: { kind: "runtime", id: JSON.stringify(["run-1", "row-1"]) } },
  ],
  activeSlotId: "slot-a",
};

test("a version-1 roster is read once and normalized into the single current ordered sequence", () => {
  const root = makeRoot("v1-normalize");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  mkdirSync(sessionHostStateDir(agentDir), { recursive: true });
  try {
    const legacy = {
      version: ROSTER_STORE_LEGACY_VERSION,
      entries: [
        { slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a", name: "Alpha", persistence: "saved" },
        { slotId: "slot-b", sessionId: "conv-b", workspace: "/ws/b" },
      ],
      activeSlotId: "slot-b",
    };
    writeFileSync(rosterStorePath(agentDir), `${JSON.stringify(legacy)}\n`, "utf8");
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    if (read.status !== "loaded") return;
    assert.equal(read.roster.version, ROSTER_STORE_VERSION, "the legacy document is normalized, not mirrored");
    assert.deepEqual(read.roster.entries, legacy.entries, "local order and payloads are preserved exactly");
    assert.equal(read.roster.activeSlotId, "slot-b", "the remembered active local slot is preserved");
    assert.deepEqual(Object.keys(read.roster).sort(), ["activeSlotId", "entries", "version"],
      "there is no second array, no legacy copy, and no order mirror");

    // The next publication writes the current version only.
    writeRosterStore(agentDir, read.roster);
    const written = JSON.parse(readFileSync(rosterStorePath(agentDir), "utf8")) as { version: number };
    assert.equal(written.version, ROSTER_STORE_VERSION);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one ordered sequence carries local slots and remote presentation identities interleaved", () => {
  const root = makeRoot("mixed-entries");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    writeRosterStore(agentDir, MIXED_DOCUMENT as StoredRoster);
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    if (read.status !== "loaded") return;
    assert.deepEqual(read.roster.entries, MIXED_DOCUMENT.entries, "the order and both entry kinds round-trip");
    const written = JSON.parse(readFileSync(rosterStorePath(agentDir), "utf8")) as {
      version: number;
      entries: Array<Record<string, unknown>>;
    };
    assert.equal(written.version, ROSTER_STORE_VERSION);
    assert.equal(written.entries.length, 4, "one array holds the whole mixed order");
    assert.equal(written.entries.filter((entry) => entry.kind === "remote").length, 2);
    assert.equal(written.entries.filter((entry) => entry.slotId !== undefined).every((entry) => entry.kind === undefined), true,
      "a local entry keeps its existing payload shape with no identity wrapper and no duplicated slot");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed, duplicated, unknown, or legacy-with-remote presentation entries refuse the whole document", () => {
  const longHostId = "h".repeat(129);
  const longOwnerId = "o".repeat(647);
  const rejected: unknown[] = [
    { ...MIXED_DOCUMENT, version: 0 },
    { ...MIXED_DOCUMENT, version: 3 },
    { ...MIXED_DOCUMENT, entries: [...MIXED_DOCUMENT.entries, { kind: "remote", hostId: "host-one", owner: { kind: "slot", id: "owner-slot-b" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "host-one", owner: { kind: "elsewhere", id: "x" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "host-one", owner: { kind: "slot" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "", owner: { kind: "slot", id: "x" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: longHostId, owner: { kind: "slot", id: "x" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "host-one", owner: { kind: "slot", id: "" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "host-one", owner: { kind: "slot", id: longOwnerId } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "remote", hostId: "host\none", owner: { kind: "slot", id: "x" } }] },
    { ...MIXED_DOCUMENT, entries: [{ kind: "other", slotId: "slot-z" }] },
    { ...MIXED_DOCUMENT, entries: [{ slotId: "slot-a" }, { slotId: "slot-a" }] },
    { version: ROSTER_STORE_LEGACY_VERSION, entries: [{ kind: "remote", hostId: "host-one", owner: { kind: "slot", id: "x" } }] },
    { ...MIXED_DOCUMENT, activeSlotId: "host-one" },
  ];
  for (const value of rejected) {
    assert.equal(parseStoredRoster(value), undefined, JSON.stringify(value)?.slice(0, 140));
  }
  // A durable slot and a legacy runtime identity for one host are distinct.
  assert.notEqual(parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [
      { kind: "remote", hostId: "h", owner: { kind: "slot", id: "row-1" } },
      { kind: "remote", hostId: "h", owner: { kind: "runtime", id: JSON.stringify(["run-1", "row-1"]) } },
    ],
  }), undefined);
});

test("a protocol-valid maximum legacy runtime tuple survives JSON escaping and round-trips", () => {
  const root = makeRoot("legacy-tuple-bound");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    // The remote row boundary admits a 256-byte id with quotes and backslashes,
    // and an owner run is a 64-byte roster-bridge identifier. Escaped, that
    // tuple is larger than either part alone, so it must persist intact.
    const maximumRowId = `${'"'.repeat(128)}${"\\".repeat(128)}`;
    const maximumRunId = "r".repeat(64);
    assert.equal(Buffer.byteLength(maximumRowId, "utf8"), 256);
    const tuple = JSON.stringify([maximumRunId, maximumRowId]);
    assert.ok(tuple.length > 512, `the escaped tuple alone is ${tuple.length} characters`);
    const roster: StoredRoster = {
      version: ROSTER_STORE_VERSION,
      entries: [
        { kind: "remote", hostId: "host-one", owner: { kind: "runtime", id: tuple } },
        { slotId: "slot-a", sessionId: "conv-a", workspace: "/ws/a" },
      ],
    };
    assert.notEqual(parseStoredRoster(roster), undefined, "a valid maximum tuple is never refused");
    writeRosterStore(agentDir, roster);
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    assert.deepEqual(read.status === "loaded" ? read.roster.entries : undefined, roster.entries,
      "the legacy identity round-trips with its escaping intact");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the 64 remembered-slot allowance is local-only and independent of remote placement references", () => {
  const root = makeRoot("local-capacity");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const locals = Array.from({ length: MAX_ROSTER_ENTRIES }, (_unused, index) => ({
      slotId: `slot-${index}`,
      sessionId: `conv-${index}`,
      workspace: "/ws",
    }));
    const remotes = Array.from({ length: 40 }, (_unused, index) => ({
      kind: "remote" as const,
      hostId: `host-${index % 4}`,
      owner: { kind: "slot" as const, id: `owner-slot-${index}` },
    }));
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [...remotes.slice(0, 20), ...locals, ...remotes.slice(20)] });
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded", "remote placement references never consume the local allowance");
    if (read.status !== "loaded") return;
    assert.equal(read.roster.entries.length, MAX_ROSTER_ENTRIES + 40);

    // One remembered slot beyond the bound still refuses, remote references or not.
    assert.equal(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [...locals, { slotId: `slot-${MAX_ROSTER_ENTRIES}`, sessionId: `conv-${MAX_ROSTER_ENTRIES}`, workspace: "/ws" }, ...remotes],
    }), undefined);

    // The shared whole-document byte bound also covers remote references.
    mkdirSync(sessionHostStateDir(agentDir), { recursive: true });
    const oversized = {
      version: ROSTER_STORE_VERSION,
      entries: Array.from({ length: 5_000 }, (_unused, index) => ({
        kind: "remote" as const,
        hostId: `host-${index}`,
        owner: { kind: "slot" as const, id: `owner-slot-${index}-${"x".repeat(200)}` },
      })),
    };
    writeFileSync(rosterStorePath(agentDir), JSON.stringify(oversized), "utf8");
    const refused = readRosterStore(agentDir);
    assert.equal(refused.status, "unavailable");
    assert.match(refused.status === "unavailable" ? refused.reason : "", /exceeds the .* supported size/);
    assert.deepEqual(JSON.parse(readFileSync(rosterStorePath(agentDir), "utf8")).entries.length, 5_000,
      "an oversized document is left exactly as it was found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Optional provider backend (issue #277 host-UI slice)
//
// The remembered LOCAL slot may carry ONE closed provider identity. Absence is
// Pi and publishes nothing at all, so every document this host wrote before
// native CLI hosting stays byte-identical; an unknown value is a malformed
// document, never a value normalized to Pi or to the first known backend.
// ---------------------------------------------------------------------------

function localSlot(roster: StoredRoster | undefined, index = 0): RosterEntry | undefined {
  const entry = roster?.entries[index];
  return entry !== undefined && isLocalRosterEntry(entry) ? entry : undefined;
}

test("the remembered roster keeps the optional closed provider backend and refuses anything else", () => {
  // Absence is Pi: no field is invented, and the existing payload is unchanged.
  const plain = parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [{ slotId: "s1", sessionId: "conv-1", workspace: "/ws", name: "Pi", persistence: "saved" }],
  });
  assert.ok(plain);
  assert.equal("backend" in (localSlot(plain) ?? {}), false, "a Pi slot publishes no backend field at all");

  // Every closed member round-trips; the field order stays after persistence.
  for (const backend of ["pi", "claude", "codex"] as const) {
    const parsed = parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/ws", backend }],
    });
    assert.equal(localSlot(parsed)?.backend, backend);
  }

  // A native slot needs no conversation id, and none is invented for it.
  const native = parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [{ slotId: "s1", workspace: "/srv/app", backend: "codex" }],
  });
  assert.equal(native?.entries.length, 1);
  assert.equal(localSlot(native)?.sessionId, undefined, "no provider conversation id is ever invented");

  // Anything outside the closed set refuses the WHOLE document.
  for (const backend of ["kittens", "", null, 1, true, "Claude"]) {
    assert.equal(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/ws", backend }],
    }), undefined, `backend ${JSON.stringify(backend)} is not a provider identity`);
  }
  // One malformed entry poisons the document even beside a valid one.
  assert.equal(parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [
      { slotId: "s1", workspace: "/ws", backend: "claude" },
      { slotId: "s2", workspace: "/ws", backend: "first-match" },
    ],
  }), undefined);

  // Publication validates too: an invalid backend never reaches the store.
  const root = makeRoot("backend");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    assert.throws(() => writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/ws", backend: "claude-codex" as never }],
    }));
    assert.equal(readRosterStore(agentDir).status, "absent", "the refused publication wrote nothing");

    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", backend: "claude" }],
    });
    const loaded = readRosterStore(agentDir);
    assert.equal(loaded.status, "loaded");
    assert.equal(localSlot(loaded.status === "loaded" ? loaded.roster : undefined)?.backend, "claude");

    // A damaged backend on disk is reported truthfully and left untouched.
    writeFileSync(rosterStorePath(agentDir), JSON.stringify({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", backend: "who-knows" }],
    }), "utf8");
    const damaged = readRosterStore(agentDir);
    assert.equal(damaged.status, "unavailable");
    assert.match(damaged.status === "unavailable" ? damaged.reason : "", /malformed/);
    assert.deepEqual(JSON.parse(readFileSync(rosterStorePath(agentDir), "utf8")).entries[0].backend, "who-knows",
      "a damaged roster is never rewritten or silently repaired");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Legacy host-side captions are only recognized for read compatibility (#903).
// ---------------------------------------------------------------------------

test("the remembered roster accepts and drops legacy captions without narrowing their old bound", () => {
  const slot = { slotId: "s1", workspace: "/srv/app", backend: "codex" };
  // Legacy Codex startup titles could be untrimmed and exceed the manual bound,
  // up to 1024 UTF-8 bytes.
  for (const displayName of [" Fleet ", "x".repeat(MAX_NATIVE_DISPLAY_NAME_CHARS + 1), "é".repeat(512)]) {
    assert.deepEqual(localSlot(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ ...slot, displayName }],
    })), slot, "the caption never enters the normalized slot or becomes its name");
  }
  // Anything outside that rule is malformed, never a truncated guess.
  for (const displayName of [
    "",
    "   ",
    "one\nline",
    "line\u2028break",
    "bell\u0007",
    "c1\u0085control",
    "y".repeat(1025),
    "\u00e9".repeat(513),
    null,
    1,
    true,
  ]) {
    assert.equal(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", backend: "claude", displayName }],
    }), undefined, `caption ${JSON.stringify(displayName)} is not a usable name`);
  }
  // One unusable caption poisons the whole document, even beside a valid slot.
  assert.equal(parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [
      { slotId: "s1", workspace: "/ws", displayName: "fine" },
      { slotId: "s2", workspace: "/ws", displayName: "no\u0000control" },
    ],
  }), undefined);
  // Reads never rewrite the source document; a later publication drops the caption.
  const root = makeRoot("display-name");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const raw = {
      version: ROSTER_STORE_VERSION,
      entries: [{ ...slot, backend: "claude", displayName: "Fleet work" }],
    } as const;
    const invalid = { ...raw, entries: [{ ...raw.entries[0]!, displayName: "bad\nname" }] };
    assert.throws(() => writeRosterStore(agentDir, invalid));
    assert.equal(readRosterStore(agentDir).status, "absent", "the refused publication wrote nothing");

    const path = rosterStorePath(agentDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(raw), "utf8");
    const expected = { version: ROSTER_STORE_VERSION, entries: [{ ...slot, backend: "claude" }] };
    assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster: expected });
    assert.equal(readFileSync(path, "utf8"), JSON.stringify(raw), "reading leaves the legacy file untouched");

    writeRosterStore(agentDir, raw);
    assert.equal(readFileSync(path, "utf8"), `${JSON.stringify(expected)}\n`, "publication never writes a caption");

    writeFileSync(path, JSON.stringify(invalid), "utf8");
    const damaged = readRosterStore(agentDir);
    assert.equal(damaged.status, "unavailable");
    assert.match(damaged.status === "unavailable" ? damaged.reason : "", /malformed/);
    assert.equal(readFileSync(path, "utf8"), JSON.stringify(invalid),
      "a damaged roster is never rewritten or silently repaired");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The remembered native restart identity (issue #277 restoration identity slice)
//
// A native CLI slot may carry the exact launch-target id and the exact
// provider-issued conversation UUID, independently. Absence publishes no field,
// so every older document stays byte-identical; a malformed value, or either
// field on a Pi slot, refuses the whole document.
// ---------------------------------------------------------------------------

const NATIVE_UUID = "0b9c3e5a-1f2d-4c6b-8a7e-9d0f1e2a3b4c";
const LATER_NATIVE_UUID = "0f1e2d3c-4b5a-4968-8776-655443322110";

test("the remembered roster keeps the exact native target and conversation identity and refuses misuse", () => {
  // Every field combination round-trips on a native slot; neither field is invented.
  for (const backend of ["claude", "codex"] as const) {
    const both = parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", displayName: "Build", backend, nativeTargetId: "work-profile", nativeConversationId: NATIVE_UUID }],
    });
    assert.deepEqual(localSlot(both), { slotId: "s1", workspace: "/srv/app", backend, nativeTargetId: "work-profile", nativeConversationId: NATIVE_UUID });
    assert.equal(localSlot(both)?.sessionId, undefined, "the opaque native id never becomes the Pi sessionId");
    const targetOnly = parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", backend, nativeTargetId: backend }],
    });
    assert.deepEqual(localSlot(targetOnly), { slotId: "s1", workspace: "/srv/app", backend, nativeTargetId: backend });
    const conversationOnly = parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/srv/app", backend, nativeConversationId: NATIVE_UUID.toUpperCase() }],
    });
    assert.equal(localSlot(conversationOnly)?.nativeConversationId, NATIVE_UUID.toUpperCase());
    assert.equal("nativeTargetId" in (localSlot(conversationOnly) ?? {}), false);
  }

  // Malformed identities refuse the WHOLE document, even beside a valid entry.
  const badConversations: unknown[] = [
    "", "latest", "last", "my session", "/home/me/.claude/projects/x.jsonl", NATIVE_UUID.slice(0, -1),
    `${NATIVE_UUID}0`, `{${NATIVE_UUID}}`, `urn:uuid:${NATIVE_UUID}`, ` ${NATIVE_UUID}`, `${NATIVE_UUID}\n`,
    NATIVE_UUID.replace(/-/g, ""), NATIVE_UUID.replace("0b", "0g"), 1, null, true, {},
  ];
  for (const nativeConversationId of badConversations) {
    assert.equal(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "ok", workspace: "/ws", backend: "claude", nativeConversationId: NATIVE_UUID },
        { slotId: "s1", workspace: "/ws", backend: "claude", nativeConversationId },
      ],
    }), undefined, `conversation ${JSON.stringify(nativeConversationId)} is not an exact provider id`);
  }
  for (const nativeTargetId of ["", "x".repeat(129), "bad\ntarget", "bad\u0085target", 7, null, false]) {
    assert.equal(parseStoredRoster({
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "s1", workspace: "/ws", backend: "codex", nativeTargetId }],
    }), undefined, `target ${JSON.stringify(nativeTargetId)} is not a native target id`);
  }

  // Either native field on a Pi slot, explicit or default, refuses the document.
  for (const piBackend of [{}, { backend: "pi" }]) {
    for (const field of [{ nativeTargetId: "claude" }, { nativeConversationId: NATIVE_UUID }]) {
      assert.equal(parseStoredRoster({
        version: ROSTER_STORE_VERSION,
        entries: [{ slotId: "s1", sessionId: "conv-1", workspace: "/ws", ...piBackend, ...field }],
      }), undefined, `a Pi slot never carries ${Object.keys(field)[0]}`);
    }
  }

  // Duplicate-slot handling is unchanged, and two slots may share a conversation id.
  assert.equal(parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [
      { slotId: "s1", workspace: "/ws", backend: "claude", nativeConversationId: NATIVE_UUID },
      { slotId: "s1", workspace: "/ws", backend: "claude" },
    ],
  }), undefined);
  assert.equal(parseStoredRoster({
    version: ROSTER_STORE_VERSION,
    entries: [
      { slotId: "s1", workspace: "/ws", backend: "claude", nativeConversationId: NATIVE_UUID },
      { slotId: "s2", workspace: "/ws", backend: "claude", nativeConversationId: NATIVE_UUID },
    ],
  })?.entries.length, 2, "no new duplicate conversation policy is imposed");
});

test("a remembered Claude title round-trips only beside its exact Claude conversation", () => {
  const claude = { slotId: "s1", workspace: "/ws", backend: "claude", nativeTargetId: "claude", nativeConversationId: NATIVE_UUID };
  assert.deepEqual(localSlot(parseStoredRoster({ version: ROSTER_STORE_VERSION, entries: [{ ...claude, claudeTitle: "Fix the build" }] })),
    { ...claude, claudeTitle: "Fix the build" });
  assert.equal("claudeTitle" in (localSlot(parseStoredRoster({ version: ROSTER_STORE_VERSION, entries: [claude] })) ?? {}), false,
    "an older slot gains no title field");
  const misuse: Record<string, unknown>[] = [
    { slotId: "s1", workspace: "/ws", backend: "claude", nativeTargetId: "claude", claudeTitle: "Orphan" },
    { slotId: "s1", backend: "claude", nativeTargetId: "claude", nativeConversationId: NATIVE_UUID, claudeTitle: "No workspace" },
    { slotId: "s1", workspace: "/ws", backend: "claude", nativeConversationId: NATIVE_UUID, claudeTitle: "No target" },
    { slotId: "s1", workspace: "/ws", backend: "codex", nativeTargetId: "codex", nativeConversationId: NATIVE_UUID, claudeTitle: "Codex" },
    { slotId: "s1", sessionId: "conv-1", workspace: "/ws", claudeTitle: "Pi" },
    { ...claude, claudeTitle: "" },
    { ...claude, claudeTitle: " padded " },
    { ...claude, claudeTitle: "line\nbreak" },
    { ...claude, claudeTitle: "x".repeat(10_000) },
    { ...claude, claudeTitle: 7 },
  ];
  for (const entry of misuse) {
    assert.equal(parseStoredRoster({ version: ROSTER_STORE_VERSION, entries: [entry] }), undefined,
      `a title without its exact Claude identity, or outside the display bound, refuses: ${JSON.stringify(entry).slice(0, 120)}`);
  }
});

test("bounded Claude titles have their own allowance and never block a roster that fits without them", () => {
  const root = makeRoot("claude-title-cap");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    // The supported 64 local slots beside many remote placements nearly fill the
    // shared bound; maximal four-byte titles on every slot would overflow it.
    const title = "\u{1F600}".repeat(MAX_NATIVE_SESSION_NAME_LENGTH);
    assert.equal(Buffer.byteLength(title, "utf8"), MAX_NATIVE_SESSION_NAME_LENGTH * 4);
    const workspace = `/${"w".repeat(780)}`;
    const remotes = (hostIdLength: number): StoredRoster["entries"] => Array.from({ length: 5_000 }, (_unused, index) => ({
      kind: "remote" as const, hostId: "h".repeat(hostIdLength), owner: { kind: "slot" as const, id: `slot-${String(index).padStart(4, "0")}` },
    }));
    const uuid = (index: number): string => `${NATIVE_UUID.slice(0, -4)}${index.toString(16).padStart(4, "0")}`;
    const entries: RosterEntry[] = Array.from({ length: MAX_ROSTER_ENTRIES }, (_, index) => ({
      slotId: `slot-${index}`, workspace, backend: "claude", nativeTargetId: "claude", nativeConversationId: uuid(index), claudeTitle: title,
    }));
    const full: StoredRoster = { version: ROSTER_STORE_VERSION, entries: [...entries, ...remotes(122)] };
    const untitled = (roster: StoredRoster): StoredRoster => ({ ...roster, entries: roster.entries.map((entry) => {
      if (!isLocalRosterEntry(entry)) return entry;
      const { claudeTitle: _omitted, ...rest } = entry;
      return rest;
    }) });
    const bytes = (roster: StoredRoster): number => Buffer.byteLength(`${JSON.stringify(roster)}\n`, "utf8");
    assert.ok(bytes(untitled(full)) <= MAX_ROSTER_FILE_BYTES, "the roster fits without titles");
    assert.ok(bytes(full) > MAX_ROSTER_FILE_BYTES, "but not with every title");
    // Every verified title survives publication and a restart read.
    writeRosterStore(agentDir, full);
    assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster: full });

    // A later identity change on a titled slot is still published, with every other title kept.
    const moved: StoredRoster = { ...full, entries: full.entries.map((entry, index) => {
      if (index !== 0 || !isLocalRosterEntry(entry)) return entry;
      const { claudeTitle: _oldTitle, ...identity } = entry;
      return { ...identity, nativeConversationId: LATER_NATIVE_UUID };
    }) };
    writeRosterStore(agentDir, moved);
    assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster: moved });

    // Titles never subsidize other data: a titleless body over the base budget is still refused.
    const padded: StoredRoster = { ...full, entries: [...untitled(full).entries.slice(0, MAX_ROSTER_ENTRIES), ...remotes(128)] };
    assert.ok(bytes(padded) > MAX_ROSTER_FILE_BYTES);
    assert.throws(() => writeRosterStore(agentDir, padded), "the unchanged base bound still refuses other data");
    assert.throws(() => writeRosterStore(agentDir, { ...padded, entries: padded.entries.map((entry) => isLocalRosterEntry(entry)
      ? { ...entry, claudeTitle: title } : entry) }), "adding titles cannot make room for it");
    assert.deepEqual(readRosterStore(agentDir), { status: "loaded", roster: moved }, "a refused publication changes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("documents without captions publish byte-identically and native identity round-trips beside Pi and remote order", () => {
  const root = makeRoot("native-identity");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const old: StoredRoster = {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "pi", sessionId: "conv-1", workspace: "/ws", name: "Pi", persistence: "saved" },
        { kind: "remote", hostId: "dest-1", owner: { kind: "slot", id: "remote-slot" } },
        { slotId: "cl", workspace: "/srv/app", backend: "claude" },
      ],
      activeSlotId: "cl",
    };
    writeRosterStore(agentDir, old);
    assert.equal(readFileSync(rosterStorePath(agentDir), "utf8"), `${JSON.stringify(old)}\n`,
      "a document without native identity is published byte-for-byte as before");

    const withIdentity: StoredRoster = {
      version: ROSTER_STORE_VERSION,
      entries: [
        old.entries[0],
        old.entries[1],
        { slotId: "cl", workspace: "/srv/app", backend: "claude", nativeTargetId: "claude", nativeConversationId: NATIVE_UUID },
        { slotId: "cx", workspace: "/srv/other", backend: "codex", nativeTargetId: "codex-alt" },
      ],
      activeSlotId: "cx",
    };
    writeRosterStore(agentDir, withIdentity);
    const loaded = readRosterStore(agentDir);
    assert.equal(loaded.status, "loaded");
    assert.deepEqual(loaded.status === "loaded" ? loaded.roster : undefined, withIdentity,
      "order, Pi sessionId, remote placement, active slot, and native identity all round-trip exactly");
    const text = readFileSync(rosterStorePath(agentDir), "utf8");
    for (const forbidden of ["file", "args", "env", "command", "executable", "credential"]) {
      assert.equal(text.includes(`"${forbidden}"`), false, `no ${forbidden} is ever persisted`);
    }

    // Publication validates too: Pi misuse never reaches the store.
    assert.throws(() => writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "pi", sessionId: "conv-1", workspace: "/ws", nativeConversationId: NATIVE_UUID }],
    }));
    const after = readRosterStore(agentDir);
    assert.deepEqual(after.status === "loaded" ? after.roster : undefined, withIdentity, "the refused publication changed nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
