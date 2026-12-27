import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import test from "node:test";
import { chromium, type Browser } from "playwright";
import { renderWithChromium } from "../src/web/browser";
import { BROWSER_GRACEFUL_CLOSE_MS, BrowserOwnershipError, installOwnedBrowserClose, OWNED_BROWSER_CLOSE_MS, ownedBrowserQuiescent, prepareOwnedBrowser } from "../src/web/browser-owned-process";
import {
  describeWindowsProcessTreeObservation,
  observeWindowsProcessTree,
  observeWindowsProcesses,
  terminateWindowsProcesses,
  type WindowsProcessTreeObservation,
} from "./helpers/windows-process-tree";

/** Bounds for fixture-owned cleanup, never product deadlines. */
const FIXTURE_KILL_BOUND_MS = 3_000;
const FIXTURE_CLOSE_BOUND_MS = 2_000;
const FIXTURE_VERIFY_BOUND_MS = 2_000;
const FIXTURE_CHANNEL_BOUND_MS = 10_000;

test("owned process bridge refuses remote, forged and incomplete ownership without signalling", () => {
  for (const candidate of [undefined, {}, { process: { pid: process.pid }, close() {}, kill() {} },
    { process: new ChildProcess(), close() {}, kill() {} }]) {
    const browser = { _connection: { toImpl: () => ({ options: { browserProcess: candidate } }) } };
    assert.throws(() => installOwnedBrowserClose(browser as unknown as Browser), /ownership bridge is unsupported/);
  }
});

test("unsupported ownership never turns a successful client close into proof of OS cleanup", async () => {
  let closes = 0;
  const browser = { close: async () => { closes++; }, isConnected: () => false };
  await assert.rejects(prepareOwnedBrowser(browser as unknown as Browser), BrowserOwnershipError);
  assert.equal(closes, 1);
});

test("a failed owned force operation reports unconfirmed closure and retains the actual child", async () => {
  const browser = await chromium.launch();
  const local = browser as unknown as { _connection: { toImpl(value: unknown): any } };
  const processOwner = local._connection.toImpl(browser).options.browserProcess;
  const kill = processOwner.kill.bind(processOwner);
  const close = browser.close.bind(browser);
  try {
    processOwner.kill = async () => { throw new Error("synthetic owned kill failure"); };
    browser.close = async () => { throw new Error("synthetic graceful failure"); };
    installOwnedBrowserClose(browser);
    await assert.rejects(browser.close(), /forced termination did not settle.*unconfirmed/);
    assert.equal(ownedBrowserQuiescent(browser), false);
    process.kill(processOwner.process.pid, 0);
  } finally { await kill(); await close(); }
});

test("a forced Chromium stop that needs over five seconds is still confirmed", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch();
  const local = browser as unknown as { _connection: { toImpl(value: unknown): any } };
  const processOwner = local._connection.toImpl(browser).options.browserProcess;
  const kill = processOwner.kill.bind(processOwner);
  try {
    browser.close = () => new Promise(() => {});
    processOwner.kill = async () => {
      await new Promise(resolve => setTimeout(resolve, 5_500));
      await kill();
    };
    installOwnedBrowserClose(browser);
    await browser.close();
    assert.equal(ownedBrowserQuiescent(browser), true);
  } finally { await kill(); }
});

/** One OS process this fixture owns, with the identity that survives a reused PID. */
interface OwnedProcess {
  pid: number;
  /** The POSIX closure keeps the PID alone; Windows keeps creation ticks. */
  identity: string;
}

/** The unchanged POSIX closure: `ps` parent links, transitively from `pid`. */
function posixDescendants(pid: number): OwnedProcess[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")
    .map(line => line.trim().split(/\s+/).map(Number));
  const result = new Set([pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const [child, parent] of rows) if (result.has(parent!) && !result.has(child!)) {
      result.add(child!); changed = true;
    }
  }
  return [...result].map(pid => ({ pid, identity: String(pid) }));
}

/**
 * OS descendant identity for the retained child, on the host's own evidence.
 *
 * POSIX reads `ps` parent links. Windows has no `ps`, so one bounded native
 * query discovers the same closure with creation identity instead. A query that
 * could not observe anything is a fixture failure here, never an empty tree: a
 * missing tool must not become proof that a process tree is absent.
 *
 * Creation order authenticates links *below* the root, so the root itself is
 * authenticated by the handle this fixture holds: a PID is only ours while the
 * retained child reports itself live. If it exited during the asynchronous
 * query, its PID may already belong to an unrelated process whose own subtree
 * would satisfy every creation-order check, and that stranger would enter the
 * cleanup set with valid identity.
 */
async function ownedProcessTree(child: ChildProcess): Promise<OwnedProcess[]> {
  const pid = child.pid;
  assert.ok(pid !== undefined && child.exitCode === null && child.signalCode === null,
    "the retained child is live before discovery, so its PID is still this fixture's");
  if (process.platform !== "win32") return posixDescendants(pid);
  const observation = await observeWindowsProcessTree({ roots: [pid] });
  assert.ok(child.exitCode === null && child.signalCode === null,
    "the retained child remained live during discovery, so the recorded tree is still this fixture's");
  if (!observation.observed) {
    assert.fail(`native process-tree discovery could not observe the owned tree: ${describeWindowsProcessTreeObservation(observation)}`);
  }
  return observation.records.map(record => ({ pid: record.pid, identity: record.creationTicks }));
}

/**
 * Which recorded processes a single observation still confirms.
 *
 * This is the whole disappearance decision, kept separate from how the host was
 * asked, so a probe that failed, timed out, or was refused retires nothing:
 * absence is only ever the product of a successful observation of the recorded
 * PIDs themselves — never of losing reachability to them from a root.
 */
function survivingFromObservation(tree: readonly OwnedProcess[], observation: WindowsProcessTreeObservation): number[] {
  if (!observation.observed) return tree.map(entry => entry.pid);
  const live = new Map(observation.records.map(record => [record.pid, record.creationTicks]));
  return tree.filter(entry => live.get(entry.pid) === entry.identity).map(entry => entry.pid);
}

/**
 * Ask the OS, directly about the recorded PIDs, which of them are still the
 * same processes. `budgetMs` is the caller's remaining deadline: the query child
 * gets no more than that, so a result can never arrive after the proof it was
 * meant to support.
 */
async function survivingProcesses(tree: readonly OwnedProcess[], budgetMs: number): Promise<number[]> {
  if (tree.length === 0) return [];
  if (process.platform !== "win32") {
    return tree.filter(entry => {
      try { process.kill(entry.pid, 0); return true; } catch { return false; }
    }).map(entry => entry.pid);
  }
  const observation = await observeWindowsProcesses({ pids: tree.map(entry => entry.pid), timeoutMs: budgetMs });
  return survivingFromObservation(tree, observation);
}

/**
 * Await one cleanup step and report whether it actually completed.
 *
 * Only the step finishing inside its own bound is true: a rejection, a timeout,
 * or a step that never arrives is false, so a hung owned kill or graceful close
 * is reported instead of being certified as settled — and instead of blocking
 * the steps that come after it.
 */
async function settlesWithin(step: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(step).then(() => true, () => false),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

test("real local Chromium hung graceful close forces owned process tree after five seconds with owner alive", { timeout: 45_000 }, async (t) => {
  const owner = process.pid;
  const browser = await chromium.launch();
  const local = browser as unknown as { _connection: { toImpl(value: unknown): any } };
  const implementation = local._connection.toImpl(browser);
  const processOwner = implementation.options.browserProcess;
  // Owned settlement is armed before the page, the probe, or any assertion can
  // fail, so a fixture failure can never strand the launched browser.
  const kill = processOwner.kill.bind(processOwner);
  const originalClose = browser.close.bind(browser);
  let recorded: OwnedProcess[] = [];
  let bodyFailed = false;
  try {
    const page = await browser.newPage();
    await page.setContent("<button>Local selector transport retained</button>");
    const child = processOwner.process as ChildProcess;
    recorded = await ownedProcessTree(child);
    assert.ok(recorded.length > 1, "fixture must observe actual Chromium descendants");
    // Hang the real process graceful-close operation, not just a disconnected
    // client promise. The same direct local browser and owned kill remain live.
    processOwner.close = () => new Promise(() => {});
    installOwnedBrowserClose(browser);
    assert.ok(local._connection.toImpl(page.mainFrame()), "local isolated-frame bridge remains available");
    const start = Date.now();
    await browser.close();
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= BROWSER_GRACEFUL_CLOSE_MS - 100 && elapsed < OWNED_BROWSER_CLOSE_MS, `elapsed=${elapsed}ms`);
    assert.equal(ownedBrowserQuiescent(browser), true);
    const deadline = Date.now() + 3000;
    let proven = false;
    let alive: number[] = recorded.map(entry => entry.pid);
    for (;;) {
      const budget = deadline - Date.now();
      // A result that could only arrive after the bound proves nothing, so the
      // loop reports the processes it last saw surviving instead.
      if (budget <= 0) break;
      alive = await survivingProcesses(recorded, budget);
      if (Date.now() >= deadline) break;
      if (alive.length === 0) { proven = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(proven, `owned descendants remain: ${alive.join(",")}`);
    assert.equal(process.pid, owner);
    process.kill(owner, 0);
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    // Every cleanup step is bounded on its own, so a pending kill can never
    // prevent the captured close from being attempted.
    const unsettled: string[] = [];
    if (!await settlesWithin(() => kill(), FIXTURE_KILL_BOUND_MS)) unsettled.push("owned kill did not settle");
    if (!await settlesWithin(() => originalClose(), FIXTURE_CLOSE_BOUND_MS)) {
      unsettled.push("captured original browser close did not settle");
    }
    // The OS recheck runs after a body failure too; it is reported either way,
    // and it only replaces the reported cause when the body itself succeeded.
    // A survivor is not merely reported: Playwright's captured kill skips the
    // tree once the browser root has closed, and a client close can never settle
    // an orphaned descendant, so the identity-checked fallback ends it here.
    if (recorded.length > 0) {
      let survived = await survivingProcesses(recorded, FIXTURE_VERIFY_BOUND_MS);
      if (process.platform === "win32" && survived.length > 0) {
        const pending = recorded.filter(entry => survived.includes(entry.pid));
        unsettled.push(...await terminateRecorded(pending, FIXTURE_KILL_BOUND_MS));
        survived = await survivingProcesses(recorded, FIXTURE_VERIFY_BOUND_MS);
      }
      if (survived.length > 0) unsettled.push(`owned Chromium descendants remain: ${survived.join(",")}`);
    }
    for (const problem of unsettled) t.diagnostic(problem);
    if (!bodyFailed) assert.deepEqual(unsettled, [], "owned browser resources were not confirmed settled");
  }
});

/**
 * End recorded processes without a PID-reuse window.
 *
 * Windows terminates each PID through the handle whose creation identity just
 * matched, so a recycled PID is never signalled as ours; a target whose identity
 * cannot be established is reported and left alone. POSIX keeps the plain
 * signal the fixtures always used.
 */
async function terminateRecorded(entries: readonly OwnedProcess[], budgetMs: number): Promise<string[]> {
  if (entries.length === 0) return [];
  if (process.platform !== "win32") {
    for (const entry of entries) {
      try { process.kill(entry.pid, "SIGKILL"); } catch { /* Already gone. */ }
    }
    return [];
  }
  const observation = await terminateWindowsProcesses({
    targets: entries.map(entry => ({ pid: entry.pid, creationTicks: entry.identity })),
    timeoutMs: budgetMs,
  });
  if (!observation.observed) return [`termination unreadable: ${describeWindowsProcessTreeObservation(observation)}`];
  return observation.outcomes
    .filter(outcome => outcome.outcome !== "terminated" && outcome.outcome !== "absent")
    .map(outcome => `pid ${outcome.pid} ${outcome.outcome}`);
}

test("a recorded descendant whose intermediate parent exited first is still verified, and a failed probe proves nothing", {
  timeout: 30_000,
  // Windows-only: this is the Windows creator-PID persistence and native
  // observation regression. A POSIX detached child would need a reaper this
  // test does not have, because under a non-reaping PID 1 it becomes a zombie
  // the fixture can never collect.
  skip: process.platform !== "win32" && "exercises Windows creator-PID persistence and native observation",
}, async (t) => {
  // The cleanup channel is armed before anything is spawned: the detached
  // grandchild connects to this fixture-owned listener and ends the moment the
  // fixture closes the connection. It needs no recorded identity and no
  // successful OS observation, and it does not depend on the intermediate
  // process either — Node closes a child's stdio handles when that child exits,
  // so a pipe inherited from it could never outlive the process this case ends.
  let channelSocket: net.Socket | undefined;
  let channelConnectionClosed: Promise<void> | undefined;
  let reportConnected: () => void = () => undefined;
  const channelConnected = new Promise<void>(resolve => { reportConnected = resolve; });
  const channel = net.createServer(socket => {
    socket.on("error", () => undefined);
    channelSocket = socket;
    channelConnectionClosed = new Promise<void>(done => socket.once("close", () => done()));
    reportConnected();
  });
  channel.on("error", () => undefined);
  channel.listen(0, "127.0.0.1");
  await once(channel, "listening");
  const channelPort = (channel.address() as net.AddressInfo).port;
  // A deterministic three-level tree: this fixture, an intermediate process, and
  // a detached grandchild. The case ends only the intermediate, so the recorded
  // descendant must be verified by identity rather than through a root walk that
  // can no longer reach it.
  const intermediate = spawn(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    // Detached so this is a genuine orphan: Windows ties a non-detached child to
    // the process that spawned it, so an attached grandchild would die with its
    // parent and never demonstrate the case under test. It reaches the fixture's
    // own channel, and exits on EOF there, whatever else this case does.
    const end = "const net = require('node:net'); const s = net.connect(${channelPort}, '127.0.0.1'); s.on('error', () => process.exit(0)); s.on('end', () => process.exit(0)); s.resume();";
    const grandchild = spawn(process.execPath, ['-e', end], { stdio: 'ignore', detached: true });
    console.log(String(grandchild.pid));
    setTimeout(() => {}, 600000);
  `], { stdio: ["ignore", "pipe", "pipe"] });
  let reported = "";
  intermediate.stdout?.on("data", data => { reported += data; });
  intermediate.stderr?.on("data", data => { reported += data; });
  const intermediateExited = once(intermediate, "exit");
  // Never an unhandled rejection on a path that stops before awaiting it.
  void intermediateExited.catch(() => undefined);
  // The intermediate's own `close` receipt: its stdio streams close only once no
  // process holds them, so this is an observation and not a guess.
  const intermediateClosed = new Promise<void>(resolve => intermediate.once("close", () => resolve()));
  let recorded: OwnedProcess[] = [];
  let bodyFailed = false;
  try {
    const started = Date.now();
    while (!/\d/.test(reported) && intermediate.exitCode === null && Date.now() - started < 20_000) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.match(reported, /\d+/, "the intermediate process reported its child");
    const grandchildPid = Number(reported.trim());
    // The channel connection is the fixture's own positive evidence that the
    // detached grandchild is running, independent of any process observation.
    assert.ok(await settlesWithin(() => channelConnected, FIXTURE_CHANNEL_BOUND_MS),
      "the detached grandchild connected to the fixture's own cleanup channel");
    recorded = await ownedProcessTree(intermediate);
    const recordedGrandchild = recorded.find(entry => entry.pid === grandchildPid);
    assert.ok(recordedGrandchild, `discovery recorded the grandchild (recorded ${recorded.map(entry => entry.pid).join(",")})`);

    // End only the intermediate process. The recorded grandchild keeps running
    // with a creator PID that is no longer live, which is exactly the state a
    // reachability walk would silently report as gone.
    intermediate.kill("SIGKILL");
    assert.ok(await settlesWithin(() => intermediateExited, FIXTURE_KILL_BOUND_MS), "the intermediate process exited");
    const [code, signal] = await intermediateExited;
    t.diagnostic(`intermediate pid ${intermediate.pid} ended code=${code} signal=${signal}`);

    const surviving = await survivingProcesses(recorded, FIXTURE_VERIFY_BOUND_MS);
    assert.ok(surviving.includes(grandchildPid),
      `recorded grandchild ${grandchildPid} must still be verified while it runs (surviving ${surviving.join(",")})`);
    if (process.platform === "win32") {
      // The contrast that makes the split load-bearing: the same tree is no
      // longer reachable from its dead root, yet direct verification of the
      // recorded PID still reports the same creation identity.
      const unreachable = await observeWindowsProcessTree({ roots: [intermediate.pid!], timeoutMs: FIXTURE_VERIFY_BOUND_MS });
      assert.equal(unreachable.observed, true, describeWindowsProcessTreeObservation(unreachable));
      if (unreachable.observed) {
        assert.equal(unreachable.records.some(record => record.pid === grandchildPid), false,
          "a dead root must not silently keep its subtree discoverable");
      }
      const identity = await observeWindowsProcesses({ pids: [grandchildPid], timeoutMs: FIXTURE_VERIFY_BOUND_MS });
      assert.equal(identity.observed, true, describeWindowsProcessTreeObservation(identity));
      if (identity.observed) {
        assert.equal(identity.records.find(record => record.pid === grandchildPid)?.creationTicks, recordedGrandchild!.identity,
          "direct verification reports the recorded creation identity");
      }
    }

    // A probe that cannot observe anything leaves disappearance unconfirmed.
    const unreadable: WindowsProcessTreeObservation = process.platform === "win32"
      // One millisecond cannot outlive a real query child, so this positively
      // witnesses a failed observation of a process that is still running.
      ? await observeWindowsProcesses({ pids: [grandchildPid], timeoutMs: 1 })
      : { observed: false, reason: "not-win32" };
    assert.equal(unreadable.observed, false, describeWindowsProcessTreeObservation(unreadable));
    assert.deepEqual(survivingFromObservation([recordedGrandchild!], unreadable), [grandchildPid],
      "a failed ownership probe never becomes proof of OS disappearance");
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    // Settle everything this case started through channels this fixture owns, in
    // an order that never depends on a successful OS observation: first the
    // channel the grandchild itself is connected to, then the intermediate's own
    // handle and pipe-close receipt, and only then identity-checked termination
    // of whatever discovery actually recorded.
    const unsettled: string[] = [];
    // A grandchild that is still starting is caught here too: waiting for the
    // connection before closing the listener means it is ended by EOF rather than
    // left behind by a listener that is already gone.
    if (!await settlesWithin(() => channelConnected, FIXTURE_CHANNEL_BOUND_MS)) {
      unsettled.push("the fixture channel never accepted a connection");
    }
    channelSocket?.end();
    // Half-closing sends EOF to the peer, which ends the grandchild; the
    // connection then closing on this side is positive proof the peer really
    // went away. Destroying first would only prove this fixture let go.
    const connectionClosed = channelConnectionClosed;
    if (connectionClosed) {
      if (!await settlesWithin(() => connectionClosed, FIXTURE_KILL_BOUND_MS)) {
        channelSocket?.destroy();
        unsettled.push("the fixture channel connection did not close");
      }
    } else {
      channelSocket?.destroy();
    }
    if (!await settlesWithin(() => new Promise<void>(resolve => channel.close(() => resolve())), FIXTURE_CLOSE_BOUND_MS)) {
      unsettled.push("the fixture channel listener did not close");
    }
    if (intermediate.exitCode === null && intermediate.signalCode === null) {
      try { intermediate.kill("SIGKILL"); } catch { /* Raced with its own exit. */ }
    }
    if (intermediate.exitCode === null && intermediate.signalCode === null
      && !await settlesWithin(() => intermediateExited, FIXTURE_KILL_BOUND_MS)) {
      unsettled.push(`intermediate pid ${intermediate.pid} did not exit`);
    }
    if (!await settlesWithin(() => intermediateClosed, FIXTURE_CLOSE_BOUND_MS)) unsettled.push("intermediate pipes did not close");
    // Identity-checked termination stays the fallback for a recorded descendant
    // the channel could not end, and it only ever touches a confirmed process.
    const descendants = recorded.filter(entry => entry.pid !== intermediate.pid);
    const present = (await survivingProcesses(descendants, FIXTURE_VERIFY_BOUND_MS))
      .map(pid => descendants.find(entry => entry.pid === pid)!);
    unsettled.push(...await terminateRecorded(present, FIXTURE_KILL_BOUND_MS));
    const survivors = await survivingProcesses(descendants, FIXTURE_VERIFY_BOUND_MS);
    if (survivors.length > 0) unsettled.push(`fixture child processes remain: ${survivors.join(",")}`);
    for (const problem of unsettled) t.diagnostic(problem);
    if (!bodyFailed) assert.deepEqual(unsettled, [], "fixture child processes were not confirmed settled");
  }
});

test("an unreadable ownership probe retires nothing, whatever the recorded tree looked like", () => {
  const recorded: OwnedProcess[] = [{ pid: 4100, identity: "134405675724366792" }, { pid: 4101, identity: "134405675724366800" }];
  for (const reason of ["query-timeout", "query-nonzero-exit", "query-output-cap", "query-output-invalid", "query-spawn-failed"] as const) {
    assert.deepEqual(survivingFromObservation(recorded, { observed: false, reason }), recorded.map(entry => entry.pid),
      `a ${reason} observation retires no recorded process`);
  }
  assert.deepEqual(survivingFromObservation(recorded, {
    observed: true,
    records: [{ pid: 4100, parentPid: 4000, creationTicks: "134405675724366792", command: "" },
      { pid: 4101, parentPid: 4000, creationTicks: "134405675724399999", command: "" }],
  }), [4100], "a live PID with different creation identity is not the recorded process");
});

test("a page already rendered is still returned when Chromium needs over five seconds to exit", { timeout: 60_000 }, async (t) => {
  const origin = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<title>Slow exit</title><p>${"useful rendered text ".repeat(5)}</p>`);
  });
  await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve));
  t.after(() => { origin.closeAllConnections(); origin.close(); });
  const { port } = origin.address() as AddressInfo;
  const launch = chromium.launch.bind(chromium);
  let closed = false;
  t.mock.method(chromium, "launch", async (...args: Parameters<typeof launch>) => {
    const browser = await launch(...args);
    const close = browser.close.bind(browser);
    browser.close = async () => {
      await new Promise(resolve => setTimeout(resolve, 5_500));
      await close();
      closed = true;
    };
    return browser;
  });
  const page = await renderWithChromium(`http://public.test:${port}/`, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: "fixture",
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: () => net.connect({ host: "127.0.0.1", port }),
  });
  assert.match(page.text, /useful rendered text/);
  assert.equal(closed, true, "the page is returned only after Chromium has closed");
});
