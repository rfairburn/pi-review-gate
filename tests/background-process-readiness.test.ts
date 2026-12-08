import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";

test("background readiness follows a process group after its original leader exits", { skip: process.platform === "win32" }, async () => {
  const leader = spawn(process.execPath, [
    "-e",
    "const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setTimeout(()=>{},600)'],{stdio:'ignore'});child.unref();",
  ], {
    detached: true,
    stdio: "ignore",
  });
  const pid = leader.pid;
  assert.ok(pid);
  const readiness = new BackgroundProcessReadiness();
  readiness.observeToolResult(
    "ShellStart",
    { content: [{ type: "text", text: `Started "descendant" as job1 (pid ${pid}).` }] },
  );
  try {
    await once(leader, "close");
    assert.equal(readiness.snapshot().running.length, 1, "the surviving descendant must keep its original process group blocked");
    const deadline = Date.now() + 3_000;
    while (readiness.snapshot().running.length > 0 && Date.now() < deadline) {
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    assert.equal(readiness.snapshot().running.length, 0);
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
  }
});

test("an unparseable ShellStart success fails closed", () => {
  const readiness = new BackgroundProcessReadiness();
  readiness.observeToolResult("ShellStart", "Started a background command but pid reporting changed.");
  const snapshot = readiness.snapshot();
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.unverifiable.length, 1);
});

test("current ShellStart prose is accepted when structured details are unavailable", () => {
  const readiness = new BackgroundProcessReadiness();
  const tracked = readiness.observeToolResult(
    "ShellStart",
    'Started "mysql-test" as job1 (pid 96410); currently running.\nFuture wake triggers (not current events): exit.',
  );
  assert.deepEqual(tracked, {
    id: "job1",
    label: "mysql-test",
    pid: 96410,
    processGroupId: 96410,
  });
  assert.equal(readiness.snapshot().unverifiable.length, 0);
});

test("structured ShellStart details are authoritative over display prose", () => {
  const readiness = new BackgroundProcessReadiness();
  const tracked = readiness.observeToolResult("ShellStart", {
    content: [{ type: "text", text: "Started output wording may change freely." }],
    details: {
      kind: "pi-review-bg-shell",
      event: "started",
      id: "job7",
      label: "structured",
      pid: 12345,
      processGroupId: 12345,
    },
  });
  assert.deepEqual(tracked, {
    id: "job7",
    label: "structured",
    pid: 12345,
    processGroupId: 12345,
  });
  assert.equal(readiness.snapshot().unverifiable.length, 0);
});

test("readiness revisions invalidate a previously observed idle state", { skip: process.platform === "win32" }, async () => {
  const readiness = new BackgroundProcessReadiness();
  const first = spawn(process.execPath, ["-e", "setTimeout(()=>{},150)"], {
    detached: true,
    stdio: "ignore",
  });
  const firstPid = first.pid;
  assert.ok(firstPid);
  readiness.observeToolResult("ShellStart", `Started "first" as job1 (pid ${firstPid}).`);
  const runningRevision = readiness.snapshot().revision;
  await once(first, "close");
  const idle = readiness.snapshot();
  assert.equal(idle.running.length, 0);
  assert.ok(idle.revision > runningRevision);

  const second = spawn(process.execPath, ["-e", "setTimeout(()=>{},150)"], {
    detached: true,
    stdio: "ignore",
  });
  const secondPid = second.pid;
  assert.ok(secondPid);
  readiness.observeToolResult("ShellStart", `Started "second" as job2 (pid ${secondPid}).`);
  try {
    const restarted = readiness.snapshot();
    assert.equal(restarted.running.length, 1);
    assert.ok(restarted.revision > idle.revision);
  } finally {
    try { process.kill(-secondPid, "SIGKILL"); } catch { /* already exited */ }
  }
});

/*
 * Windows ownership record contract (#99 follow-up). These run on every
 * platform — they exercise the verdict and record logic directly, which is
 * exactly what the harness readiness tracker and the in-process controller
 * apply on win32. The native end-to-end behavior (job object, watchdog, stop
 * file) is covered by background-shell-windows.test.ts on Windows CI.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createBackgroundJobOwnership,
  ownershipVerdict,
  readOwnershipRecord,
  requestWindowsOwnershipStop,
} from "../src/background-shell/ownership";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A pid that is (for all practical purposes) dead right now. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},20)"], { stdio: "ignore" });
  assert.ok(child.pid);
  await once(child, "close");
  return child.pid;
}

test("ownership identity is unique per job and paths never collide", () => {
  const a = createBackgroundJobOwnership();
  const b = createBackgroundJobOwnership();
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.markerPath, b.markerPath);
  assert.notEqual(a.stopPath, b.stopPath);
  assert.ok(a.markerPath.length > 0 && a.stopPath.length > 0);
});

test("ownership record parsing accepts only well-formed records", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-rec-"));
  try {
    const p = join(dir, "rec.job");
    assert.equal(readOwnershipRecord(p), undefined, "missing file is absent evidence");
    writeFileSync(p, "1234 running\n");
    assert.deepEqual(readOwnershipRecord(p), { pid: 1234, state: "running" });
    writeFileSync(p, "0 failed");
    assert.deepEqual(readOwnershipRecord(p), { pid: 0, state: "failed" });
    for (const garbage of ["", "   ", "running", "abc running\n", "-5 running\n", "12 released-ish\n"]) {
      writeFileSync(p, garbage);
      assert.equal(readOwnershipRecord(p), undefined, `malformed record is absent evidence: ${JSON.stringify(garbage)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verdict: a live root always reports running, even with no record yet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-v1-"));
  try {
    const marker = join(dir, "v.job");
    assert.equal(ownershipVerdict(marker, true, isAlive), "running", "startup window before the first record");
    writeFileSync(marker, "999 running\n");
    assert.equal(ownershipVerdict(marker, true, isAlive), "running");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verdict: after root exit, only verified completion clears the job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-v2-"));
  try {
    const marker = join(dir, "v.job");
    const dead = await deadPid();
    // Missing or unreadable evidence after root exit is UNVERIFIABLE — it must
    // keep readiness blocked, never look like completion.
    assert.equal(ownershipVerdict(marker, false, isAlive), "unverifiable", "missing record");
    writeFileSync(marker, "nonsense\n");
    assert.equal(ownershipVerdict(marker, false, isAlive), "unverifiable", "malformed record");
    // A running record naming a LIVE watchdog keeps the job running...
    writeFileSync(marker, `${process.pid} running\n`);
    assert.equal(ownershipVerdict(marker, false, isAlive), "running", "live watchdog holds the job");
    // ...and a dead watchdog pid verifies it clear: KILL_ON_JOB_CLOSE made the
    // kernel kill every member when the sole handle closed.
    writeFileSync(marker, `${dead} running\n`);
    assert.equal(ownershipVerdict(marker, false, isAlive), "clear", "dead watchdog = verified completion");
    // Explicit terminal states are verified completion too.
    for (const state of ["released", "terminated", "failed"] as const) {
      writeFileSync(marker, `0 ${state}\n`);
      assert.equal(ownershipVerdict(marker, false, isAlive), "clear", `terminal state ${state}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop requests follow the contract", () => {
  const ownership = createBackgroundJobOwnership();
  requestWindowsOwnershipStop(ownership);
  assert.ok(require("node:fs").existsSync(ownership.stopPath), "stop file written");
  requestWindowsOwnershipStop(undefined); // no-op, must not throw
});

test("structured ShellStart details carry the ownership marker into tracking", () => {
  const readiness = new BackgroundProcessReadiness();
  const tracked = readiness.observeToolResult("ShellStart", {
    content: [{ type: "text", text: "Started \"win-job\" as job9 (pid 4242); currently running." }],
    details: {
      kind: "pi-review-bg-shell",
      event: "started",
      id: "job9",
      label: "win-job",
      pid: 4242,
      ownershipMarker: "C:\\Users\\ci\\AppData\\Local\\Temp\\pi-review-bg-abc123.job",
    },
  });
  assert.deepEqual(tracked, {
    id: "job9",
    label: "win-job",
    pid: 4242,
    processGroupId: 4242,
    ownershipMarker: "C:\\Users\\ci\\AppData\\Local\\Temp\\pi-review-bg-abc123.job",
  });
});

/*
 * #596 part 2: the per-snapshot `ownership: "unverifiable"` observation. These
 * are Windows-gated because the flag is computed only on the win32 ownership
 * routes. `running` membership itself must not change anywhere: an
 * unverifiable job keeps blocking readiness exactly as before, a positively
 * running job and a verified terminal record behave exactly as before, and the
 * stored tracker is never mutated (there is one representation of each job).
 */

function structuredStart(details: Record<string, unknown>): unknown {
  return { content: [{ type: "text", text: "Started output wording may change freely." }], details };
}

test("missing Windows ownership evidence after root exit flags the still-blocking entry", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-snap-missing-"));
  try {
    const marker = join(dir, "missing.job");
    const dead = await deadPid();
    const readiness = new BackgroundProcessReadiness();
    const tracked = readiness.observeToolResult("ShellStart", structuredStart({
      kind: "pi-review-bg-shell",
      event: "started",
      id: "jobU",
      label: "unverifiable job",
      pid: dead,
      processGroupId: dead,
      ownershipMarker: marker,
    }));
    assert.ok(tracked, "the structured result is tracked");
    assert.equal("ownership" in tracked, false, "the observation is never persisted on the tracker");

    const first = readiness.snapshot();
    assert.equal(first.running.length, 1, "missing evidence after root exit keeps blocking readiness");
    assert.equal(first.running[0]?.id, "jobU");
    assert.equal(first.running[0]?.ownership, "unverifiable");

    // A malformed record is the same absent evidence.
    writeFileSync(marker, "not a record\n");
    const malformed = readiness.snapshot();
    assert.equal(malformed.running.length, 1);
    assert.equal(malformed.running[0]?.ownership, "unverifiable");

    // Fresh objects per snapshot: consumers cannot mutate readiness through one,
    // and the stored tracker stays exactly as it was observed.
    const second = readiness.snapshot();
    assert.notEqual(first.running[0], second.running[0], "each snapshot hands out a fresh entry");
    assert.equal(second.running[0]?.ownership, "unverifiable");
    assert.equal("ownership" in tracked, false);
    assert.equal(tracked.ownership, undefined);
    assert.equal(readiness.snapshot().running.length, 1, "the flag never clears the job by itself");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("positively running Windows jobs carry no unverifiable flag", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-snap-running-"));
  try {
    const marker = join(dir, "running.job");
    const dead = await deadPid();
    const readiness = new BackgroundProcessReadiness();
    writeFileSync(marker, `${process.pid} running\n`);
    readiness.observeToolResult("ShellStart", structuredStart({
      kind: "pi-review-bg-shell",
      event: "started",
      id: "jobHeld",
      label: "live watchdog",
      pid: dead,
      processGroupId: dead,
      ownershipMarker: marker,
    }));
    const held = readiness.snapshot();
    assert.equal(held.running.length, 1, "a live watchdog keeps its job accounted for");
    assert.equal(held.running[0]?.ownership, undefined, "positive evidence is not an unverifiable blocker");

    // The startup window: a live root with no record yet is positively running.
    const liveRoot = new BackgroundProcessReadiness();
    liveRoot.observeToolResult("ShellStart", structuredStart({
      kind: "pi-review-bg-shell",
      event: "started",
      id: "jobLive",
      label: "live root",
      pid: process.pid,
      processGroupId: process.pid,
      ownershipMarker: join(dir, "never-written.job"),
    }));
    const running = liveRoot.snapshot();
    assert.equal(running.running.length, 1);
    assert.equal(running.running[0]?.ownership, undefined, "a live root is not an unverifiable blocker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a verified terminal Windows record clears the entry with or without the flag", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-snap-clear-"));
  try {
    const dead = await deadPid();
    // A fresh marker and a fresh tracked blocker per terminal state, so each
    // state's clearance is observed on its own job rather than on one the
    // previous iteration already removed.
    for (const state of ["released", "terminated", "failed"] as const) {
      const marker = join(dir, `terminal-${state}.job`);
      const readiness = new BackgroundProcessReadiness();
      readiness.observeToolResult("ShellStart", structuredStart({
        kind: "pi-review-bg-shell",
        event: "started",
        id: `jobDone-${state}`,
        label: "terminal",
        pid: dead,
        processGroupId: dead,
        ownershipMarker: marker,
      }));
      const blocked = readiness.snapshot();
      assert.equal(blocked.running.length, 1, `${state}: the job blocks before its record exists`);
      assert.equal(blocked.running[0]?.ownership, "unverifiable", `${state}: missing evidence is flagged first`);
      writeFileSync(marker, `0 ${state}\n`);
      const cleared = readiness.snapshot();
      assert.equal(cleared.running.length, 0, `terminal state ${state} verifies the job clear exactly as before`);
      assert.ok(cleared.revision > blocked.revision, `${state}: clearing advances the revision`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Store/MSIX route flags only a dead launcher with unverifiable evidence", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-owner-snap-msix-"));
  try {
    const dead = await deadPid();
    const observe = (marker: string) => {
      const readiness = new BackgroundProcessReadiness();
      readiness.observeToolResult("ShellStart", structuredStart({
        kind: "pi-review-bg-shell",
        event: "started",
        id: "jobStore",
        label: "store job",
        pid: dead,
        ownershipMarker: marker,
        ownershipRoute: "msix",
      }));
      return readiness;
    };

    const missing = join(dir, "missing-msix.job");
    const blocked = observe(missing).snapshot();
    assert.equal(blocked.running.length, 1, "a Store job with no record stays blocked");
    assert.equal(blocked.running[0]?.ownership, "unverifiable");

    const held = join(dir, "held-msix.job");
    writeFileSync(held, `${process.pid} running msix\n`);
    const heldSnapshot = observe(held).snapshot();
    assert.equal(heldSnapshot.running.length, 1);
    assert.equal(heldSnapshot.running[0]?.ownership, undefined, "a live watchdog is positive evidence");

    // A possibly reused live launcher pid only suppresses the flag; the job
    // stays blocked exactly as it was.
    const suppressed = new BackgroundProcessReadiness();
    suppressed.observeToolResult("ShellStart", structuredStart({
      kind: "pi-review-bg-shell",
      event: "started",
      id: "jobReuse",
      label: "reused launcher",
      pid: process.pid,
      ownershipMarker: join(dir, "never-written-msix.job"),
      ownershipRoute: "msix",
    }));
    const suppressedSnapshot = suppressed.snapshot();
    assert.equal(suppressedSnapshot.running.length, 1, "a live launcher pid never clears the job");
    assert.equal(suppressedSnapshot.running[0]?.ownership, undefined);

    const terminal = join(dir, "terminal-msix.job");
    writeFileSync(terminal, "4242 released msix\n");
    assert.equal(observe(terminal).snapshot().running.length, 0, "an explicit terminal Store record clears");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POSIX readiness entries never carry the Windows ownership observation", { skip: process.platform === "win32" }, async () => {
  const live = spawn(process.execPath, ["-e", "setTimeout(()=>{},150)"], { detached: true, stdio: "ignore" });
  const pid = live.pid;
  assert.ok(pid);
  try {
    const readiness = new BackgroundProcessReadiness();
    readiness.observeToolResult("ShellStart", `Started "posix" as job1 (pid ${pid}).`);
    const snapshot = readiness.snapshot();
    assert.equal(snapshot.running.length, 1);
    assert.equal(snapshot.running[0]?.ownership, undefined);
    assert.equal("ownership" in (snapshot.running[0] ?? {}), false);
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
  }
});
