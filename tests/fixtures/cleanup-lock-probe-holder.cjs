"use strict";

// One owned helper process for the bounded cleanup-lock regressions, in the role
// named by argv[2]:
//
//   holder <stateRoot> [sentinelPath]
//     Acquires the REAL cleanup lock through the production entry point in its own
//     process, reports the published record over IPC, and exits after an ordinary
//     release. It never deletes a lock file directly: the only removal is the
//     production identity-guarded release.
//
//     When `sentinelPath` is given it also acts as its own release coordinator:
//     as soon as that path exists — written by a contender the moment it enters a
//     foreign birth query, synchronous or not — this process releases through the
//     production release path. The contender cannot ask for that release itself,
//     because on the old path it is blocked inside the query, so the observation
//     and the release have to live in another owned process.
//
//   probe
//     A stand-in for one native owner-birth helper. It queries no process and no
//     filesystem at all, and loads no production module, so its own start-up costs
//     no native birth query; it stays alive until its owning test tells it to exit, so
//     a test observes the real window in which a native `ps` or PowerShell query
//     would still have been running, and a real `close` event is the only thing
//     that ends it. `hold` is deliberately ignored, which models a helper whose
//     close cannot be confirmed.
//
//   contender <stateRoot> <sentinelPath> <outcomePath>
//     A contender that takes the cleanup lock as soon as the holder releases, then
//     exits on its own. It reports how long its OWN event loop took to drain after
//     the acquisition succeeded, which is the only way to see a join deadline that
//     stayed referenced after its helper had already closed: the acquisition promise
//     resolves promptly either way, and this process is what would linger. It uses
//     no IPC channel precisely so that natural exit stays measurable.
//
//   noisy <exitCode> <marker> [candidateCount]
//     A helper that dies on purpose for the caller's diagnostics regression: it
//     reports one ordinary `failed` message over IPC, writes an identifiable line
//     to stderr, and exits with the requested code without ever acquiring
//     anything. The owning test asserts that the caller's failure report carries
//     the exit code, the messages it did see, and this helper's stderr tail.
//
//   boom
//     Throws as soon as it starts, so the fixture's own uncaught-exception and
//     unhandled-rejection contract is exercised: the owning test must see an
//     `error` message carrying the stack, and a fixture-specific exit code rather
//     than a silent disappearance.
//
//   slowidentity <stateRoot> <outcomePath> <delayMs>
//     A contender whose OWN owner-birth identity query costs more than the whole
//     cleanup budget — the cold-host shape that used to consume the wait before
//     the first publication attempt. It installs the query through the same
//     coordination seam production consults, acquires the real cleanup lock on an
//     empty state root, and reports whether it acquired and how long the
//     acquisition took. No IPC channel, so its natural exit stays measurable.
//
// These roles exist so the regressions run against real processes and real close
// events instead of timers, on every supported platform.

const fs = require("node:fs");
const path = require("node:path");

/**
 * Loaded only by the roles that actually run the production acquisition path.
 * Requiring `prepare-application.cjs` loads `managed-generations.cjs`, which learns
 * this process's own owner identity synchronously at load time — one targeted `ps`
 * on darwin, one PowerShell launch on win32. The `probe` role queries no process and
 * no filesystem, so loading it there would spend a real native birth query inside
 * the window its owning test measures.
 */
function loadPrepare() {
  return require(path.join(__dirname, "..", "..", "scripts", "prepare-application.cjs"));
}

const CLEANUP_LOCK_NAME = "cleanup.lock";
/** The fixture's own failure code: it threw, rather than being told "unavailable". */
const FIXTURE_ERROR_EXIT_CODE = 4;
/** The synchronous sleep signal used to model a native query's real cost. */
const SLEEP_SIGNAL = new Int32Array(new SharedArrayBuffer(4));

/**
 * Report a fixture defect — an exception or a rejection, never an ordinary
 * "coordination unavailable" answer — to the owning test, then leave with a code
 * that distinguishes it from both a successful release and an acquisition that
 * legitimately returned null.
 */
function reportFatal(error) {
  const stack = error !== null && typeof error === "object" && typeof error.stack === "string"
    ? error.stack
    : String(error);
  try {
    fs.writeSync(2, `cleanup-lock-probe-holder: ${stack}\n`);
  } catch {
    // A stderr that cannot be written cannot hide the IPC report below.
  }
  send({ type: "error", pid: process.pid, stack }, () => process.exit(FIXTURE_ERROR_EXIT_CODE));
}

process.on("uncaughtException", (error) => reportFatal(error));
process.on("unhandledRejection", (reason) => reportFatal(reason));

/** Send one message, running `then` once it has actually been handed off. */
function send(message, then) {
  if (typeof process.send !== "function") {
    if (then !== undefined) then();
    return;
  }
  process.send(message, () => {
    if (then !== undefined) then();
  });
}

/** The record currently at the canonical cleanup entry, or null. */
function readRecord(stateRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateRoot, CLEANUP_LOCK_NAME), "utf8"));
  } catch {
    return null;
  }
}

/**
 * The private publication candidates left in the state root. A failed holder that
 * says nothing about them cannot tell a discarded candidate from a clean give-up.
 */
function publicationCandidates(stateRoot) {
  try {
    return fs.readdirSync(stateRoot).filter((name) => name.startsWith(".cleanup.lock."));
  } catch {
    return [];
  }
}

function runProbe() {
  // Nothing here is time-based: only an explicit instruction from the owning test,
  // or a real termination signal, ends this process. Leaving when the channel
  // closes means a helper can never outlive the test that owns it.
  const keepAlive = setInterval(() => {}, 60_000);
  process.on("disconnect", () => process.exit(0));
  process.on("message", (message) => {
    if (message === "hold") return;
    if (message === "finish") {
      clearInterval(keepAlive);
      process.exit(0);
      return;
    }
    if (message === "fail") {
      clearInterval(keepAlive);
      process.exit(3);
    }
  });
  send({ type: "ready" });
}

async function runHolder(stateRoot, sentinelPath) {
  const loadedAt = Date.now();
  const prepare = loadPrepare();
  const loadMs = Date.now() - loadedAt;
  process.on("disconnect", () => process.exit(0));
  const acquireStartedAt = Date.now();
  const lock = await prepare.__test.acquireCleanupLock(stateRoot);
  const acquireMs = Date.now() - acquireStartedAt;
  if (lock === null) {
    // Everything the caller needs to tell WHY this holder gave up, gathered from
    // the state this holder actually observed. The errno and the leftover-candidate
    // list come FIRST: a caller that bounds what it quotes must never lose the two
    // fields that identify the failure. The errno is a diagnostics-only test seam
    // that production output never consults.
    send({
      publishErrno: typeof prepare.__test.lastLockPublishErrno === "function"
        ? prepare.__test.lastLockPublishErrno()
        : "",
      candidates: publicationCandidates(stateRoot),
      type: "failed",
      pid: process.pid,
      acquireMs,
      loadMs,
      lockPresent: fs.existsSync(path.join(stateRoot, CLEANUP_LOCK_NAME)),
    }, () => process.exit(1));
    return;
  }
  const record = readRecord(stateRoot);
  send({
    type: "held",
    pid: process.pid,
    birth: typeof record?.birth === "string" ? record.birth : "",
    nonce: typeof record?.nonce === "string" ? record.nonce : "",
  });
  let released = false;
  const release = (reason) => {
    if (released) return;
    released = true;
    // An ordinary release: the identity-guarded release removes exactly this
    // owner's record, then the holder exits normally.
    lock.release();
    const after = readRecord(stateRoot);
    send({ type: "released", pid: process.pid, reason, present: after !== null }, () => process.exit(0));
  };
  process.on("message", (message) => {
    if (message !== "release") return;
    release("requested");
  });
  if (typeof sentinelPath !== "string" || sentinelPath.length === 0) return;
  // The coordinator half of this role: poll for the sentinel in THIS process, so a
  // contender that is blocked inside a synchronous query is still observed. The
  // poll is bounded by the holder's own lifetime — it holds until it is told to
  // stop, which is the point of the fixture.
  const watch = setInterval(() => {
    if (!fs.existsSync(sentinelPath)) return;
    clearInterval(watch);
    release("sentinel");
  }, 10);
}

/**
 * One owned helper that closes promptly once asked, which is the case a leftover
 * join deadline timer hides: the join wins, the acquisition resolves promptly, and
 * only this process's own drain reveals a referenced timer.
 */
function installPromptlyClosingHelper(internals, sentinel) {
  const verdict = { identity: "", reason: "canceled" };
  internals.startOwnerIdentityProbe = () => {
    // Entering a birth query is what the holder's coordinator watches for.
    if (!fs.existsSync(sentinel)) fs.writeFileSync(sentinel, "entered\n");
    let settle;
    const close = new Promise((resolve) => { settle = resolve; });
    const handle = {
      state: "pending",
      verdict: undefined,
      close,
      cancel() {
        if (handle.state !== "pending") return;
        handle.state = "closed";
        handle.verdict = verdict;
        settle(verdict);
      },
    };
    return { status: "started", probe: handle };
  };
  internals.ownerProbeSlotState = () => "free";
}

async function runContender(stateRoot, sentinel, outcomePath) {
  if ([stateRoot, sentinel, outcomePath].some((value) => typeof value !== "string" || value.length === 0)) {
    process.exit(2);
    return;
  }
  const prepare = loadPrepare();
  const generations = require(path.join(__dirname, "..", "..", "scripts", "managed-generations.cjs"));
  installPromptlyClosingHelper(generations.coordinationInternals, sentinel);
  const lock = await prepare.__test.acquireCleanupLock(stateRoot);
  const acquiredAt = Date.now();
  if (lock !== null) lock.release();
  // `beforeExit` IS the drain: a timer still referenced here pushes it out by the
  // rest of the cleanup budget. Nothing in this role ever calls `process.exit()`.
  let written = false;
  process.on("beforeExit", () => {
    if (written) return;
    written = true;
    fs.writeFileSync(outcomePath, `${JSON.stringify({
      acquired: lock !== null,
      drainMs: Date.now() - acquiredAt,
    })}\n`);
  });
}

/** Die on purpose, with evidence on both channels, for the caller's diagnostics. */
function runNoisy(exitCode, marker, candidateCount) {
  const code = Number.isInteger(exitCode) && exitCode > 0 ? exitCode : 3;
  const text = typeof marker === "string" && marker.length > 0 ? marker : "noisy-helper";
  // A realistic failure report at the size a real contended state root can reach:
  // the errno the production wait gave up on and the leftover candidate list
  // FIRST, then the rest. The caller may ask for any number of candidates, so a
  // regression can force this payload past the size its generic quote bounds —
  // which is exactly the case where a byte-slice would cut names in half.
  const count = Number.isInteger(candidateCount) && candidateCount > 0 ? candidateCount : 8;
  const candidates = Array.from({ length: count }, (_unused, index) =>
    `.cleanup.lock.${text}-cand${index}-${"0".repeat(24)}`);
  send({
    publishErrno: "EPERM",
    candidates,
    type: "failed",
    pid: process.pid,
    candidateCount: count,
    marker: text,
    acquireMs: 2_004,
    loadMs: 41,
    lockPresent: false,
  }, () => {
    // Written synchronously so the parent's stderr tail is complete before the
    // child's stdio can close.
    fs.writeSync(2, `${text}: writing to stderr before exiting ${code}\n`);
    process.exit(code);
  });
}

/**
 * A contender whose own birth identity query costs `delayMs`, installed through
 * the coordination seam production actually consults. The acquisition must still
 * succeed on an empty state root: the query's cost belongs to the caller's
 * preparation, never to the wait's own budget.
 */
async function runSlowIdentity(stateRoot, outcomePath, delayArg) {
  if ([stateRoot, outcomePath].some((value) => typeof value !== "string" || value.length === 0)) {
    process.exit(2);
    return;
  }
  const delayMs = Number(delayArg);
  if (!(delayMs > 0)) {
    process.exit(2);
    return;
  }
  const prepare = loadPrepare();
  const generations = require(path.join(__dirname, "..", "..", "scripts", "managed-generations.cjs"));
  const restore = generations.coordinationInternals.setOwnerIdentityQuery(() => {
    // A genuine synchronous stall of the same shape as a cold `ps`/PowerShell
    // query, not a promise that would let the event loop proceed around it.
    Atomics.wait(SLEEP_SIGNAL, 0, 0, delayMs);
    return `win32:injected-slow-owner-identity-${process.pid}`;
  });
  const startedAt = Date.now();
  const lock = await prepare.__test.acquireCleanupLock(stateRoot);
  const elapsedMs = Date.now() - startedAt;
  if (lock !== null) lock.release();
  restore();
  // Published atomically: `writeFileSync` creates the path before its bytes are
  // complete, so the owning test must never be able to observe a half-written
  // outcome. A same-directory rename is the whole-file hand-off.
  const temporary = `${outcomePath}.writing`;
  fs.writeFileSync(temporary, `${JSON.stringify({
    acquired: lock !== null,
    elapsedMs,
    delayMs,
    candidates: publicationCandidates(stateRoot),
  })}\n`);
  fs.renameSync(temporary, outcomePath);
}

const role = process.argv[2];
if (role === "probe") {
  runProbe();
} else if (role === "holder") {
  const stateRoot = process.argv[3];
  if (typeof stateRoot !== "string" || stateRoot.length === 0) {
    process.exit(2);
  } else {
    void runHolder(stateRoot, process.argv[4]);
  }
} else if (role === "contender") {
  void runContender(process.argv[3], process.argv[4], process.argv[5]);
} else if (role === "slowidentity") {
  void runSlowIdentity(process.argv[3], process.argv[4], process.argv[5]);
} else if (role === "noisy") {
  runNoisy(Number(process.argv[3]), process.argv[4], Number(process.argv[5]));
} else if (role === "boom") {
  throw new Error("cleanup-lock-probe-holder: injected fixture failure");
} else {
  process.exit(2);
}
