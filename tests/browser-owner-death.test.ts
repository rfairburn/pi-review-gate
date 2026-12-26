import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { test } from "node:test";
import { once } from "node:events";
import {
  describeWindowsProcessTreeObservation,
  observeWindowsProcessTree,
  observeWindowsProcesses,
  terminateWindowsProcesses,
} from "./helpers/windows-process-tree";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Bounds for fixture-owned settlement, never product deadlines. */
const FIXTURE_OWNER_EXIT_BOUND_MS = 10_000;
const FIXTURE_RESOURCE_BOUND_MS = 2_000;
const FIXTURE_BROWSER_CLOSE_BOUND_MS = 15_000;
/**
 * The product may spend five seconds closing Chromium and five more forcing it;
 * the rest is room for a busy machine to finish the exits.
 */
const CLEANUP_BOUND_MS = 20_000;

/** One OS process, with the identity this host can prove for it. */
interface ProcessEntry {
  pid: number;
  parent: number;
  command: string;
  /** POSIX proves identity with the command line; Windows with creation ticks. */
  identity: string;
}

/** The unchanged POSIX table: `ps` parent links and command lines. */
function posixProcesses(): ProcessEntry[] {
  return execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).trim().split("\n").map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)!;
    return { pid: Number(match[1]), parent: Number(match[2]), command: match[3], identity: match[3] };
  });
}

/**
 * One process-table read.
 *
 * A read that could not happen is reported as a reason and never as an empty
 * table: only a successful observation may retire a recorded process. POSIX
 * reads `ps`; Windows has no `ps`, so one bounded native query reports the same
 * parent-linked subtree with creation identity instead.
 */
type ProcessTable =
  | { observed: true; entries: ProcessEntry[] }
  | { observed: false; reason: string };

const asTable = (records: Array<{ pid: number; parentPid: number; creationTicks: string; command: string }>): ProcessTable => ({
  observed: true,
  entries: records.map(record => ({
    pid: record.pid,
    parent: record.parentPid,
    command: record.command,
    identity: record.creationTicks,
  })),
});

/**
 * Discovery: the live subtree of `rootPid`, with ownership validated by
 * creation order on Windows. Never use this to decide whether a previously
 * recorded process is still running.
 */
async function discoverOwned(rootPid: number, commandLines: boolean): Promise<ProcessTable> {
  if (process.platform !== "win32") {
    try {
      return { observed: true, entries: posixProcesses() };
    } catch (error) {
      return { observed: false, reason: `process table: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const observation = await observeWindowsProcessTree({ roots: [rootPid], commandLines });
  if (!observation.observed) return { observed: false, reason: describeWindowsProcessTreeObservation(observation) };
  return asTable(observation.records);
}

/**
 * Verification: the recorded PIDs themselves, each checked by creation
 * identity, with no requirement that they still be reachable from the root —
 * an intermediate process that exits first would otherwise hide its still
 * running children. `budgetMs` is the caller's remaining deadline.
 */
async function verifyOwned(pids: readonly number[], budgetMs: number): Promise<ProcessTable> {
  if (pids.length === 0) return { observed: true, entries: [] };
  if (process.platform !== "win32") {
    try {
      const recorded = new Set(pids);
      return { observed: true, entries: posixProcesses().filter(entry => recorded.has(entry.pid)) };
    } catch (error) {
      return { observed: false, reason: `process table: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const observation = await observeWindowsProcesses({ pids: [...new Set(pids)], timeoutMs: budgetMs });
  if (!observation.observed) return { observed: false, reason: describeWindowsProcessTreeObservation(observation) };
  return asTable(observation.records);
}

/** Presence plus identity, so a recycled PID is never read as the recorded process. */
function isSameProcess(entries: readonly ProcessEntry[], recorded: ProcessEntry): boolean {
  return entries.some(entry => entry.pid === recorded.pid && entry.identity === recorded.identity);
}

/**
 * True only when the OS says no process holds this PID, so the recorded one is
 * gone. Any other answer, including a reused PID, leaves it unproven. Unlike a
 * Windows process query, this costs none of the cleanup bound it checks.
 */
function pidIsFree(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** The recorded processes whose PID is still held once exits already under way had time to finish. */
async function stillHeld(entries: readonly ProcessEntry[], ms: number): Promise<ProcessEntry[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const held = entries.filter(entry => !pidIsFree(entry.pid));
    if (held.length === 0 || Date.now() >= deadline) return held;
    await pause(20);
  }
}

/**
 * End recorded processes without a PID-reuse window.
 *
 * Windows terminates each PID through the handle whose creation identity just
 * matched it, so a recycled PID is never signalled as ours and a target whose
 * identity cannot be established is reported instead of touched. POSIX keeps
 * the plain signal the fixtures always used.
 */
async function terminateRecorded(entries: readonly ProcessEntry[], budgetMs: number): Promise<string[]> {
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
  if (!observation.observed) return [`owned termination unreadable: ${describeWindowsProcessTreeObservation(observation)}`];
  return observation.outcomes
    .filter(outcome => outcome.outcome !== "terminated" && outcome.outcome !== "absent")
    .map(outcome => `owned pid ${outcome.pid} ${outcome.outcome}`);
}

/**
 * Run one settlement step and report whether it actually completed.
 *
 * Only the step finishing inside its own bound is true: a rejection, a timeout,
 * or a step that never arrives is false, so cleanup can never certify a resource
 * it did not see settle.
 */
async function settlesWithin(step: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(step).then(() => true, () => false),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Settle every resource this fixture started, whatever already failed.
 *
 * Each step is independent and bounded, and each requires a positive receipt:
 * the owner's own browser-closure control while it is still live, the owner's
 * exit, both stdio `close` events, the upstream sockets, the origin listener's
 * `close` event, and an identity-checked end plus re-observation of every
 * recorded process. Sockets and the listener are settled before any process
 * probing, so a slow or unreadable table can never delay them. Unsettled
 * resources are returned for the caller to fail on, never ignored.
 */
async function settleFixture(fixture: {
  owner?: ChildProcess;
  /** Resolves when the owner's stdout and stderr have both closed. */
  stdio?: Promise<void>;
  /** Asks a still-live owner to close every browser it launched. */
  closeBrowsers?: () => Promise<boolean>;
  owned: ProcessEntry[];
  sockets: Set<net.Socket>;
  origin?: ReturnType<typeof createServer>;
  /** Resolves on the origin server's real `close` event. */
  originClosed?: Promise<void>;
  originListening: boolean;
}): Promise<string[]> {
  const unsettled: string[] = [];
  const owner = fixture.owner;
  if (owner) {
    // A dead owner writes nothing more; its pipe errors are not fixture errors.
    owner.stdin?.once("error", () => undefined);
    owner.stdout?.once("error", () => undefined);
    owner.stderr?.once("error", () => undefined);
    // End the browsers the owner itself launched before ending the owner, so
    // Chromium is never left to the accident of a broken pipe.
    if (owner.exitCode === null && owner.signalCode === null && fixture.closeBrowsers) {
      if (!await fixture.closeBrowsers().catch(() => false)) unsettled.push("owner did not confirm closing its launched browsers");
    }
    // Never signal a child this fixture already observed exiting: Node records
    // exitCode/signalCode before it emits `exit`, so both being null is the
    // positive statement that the owner is still live and still ours to stop.
    if (owner.exitCode === null && owner.signalCode === null) {
      try {
        owner.kill("SIGKILL");
      } catch {
        // Raced with its own exit.
      }
    }
    if (owner.exitCode === null && owner.signalCode === null
      && !await settlesWithin(() => once(owner, "exit"), FIXTURE_OWNER_EXIT_BOUND_MS)) {
      unsettled.push(`owner pid ${owner.pid} did not exit`);
    }
    // The stdio receipt registered at spawn is the positive proof: it resolves
    // only on both real `close` events, so destroying below never substitutes
    // for observing them.
    const stdioClosed = fixture.stdio;
    if (!stdioClosed || !await settlesWithin(() => stdioClosed, FIXTURE_RESOURCE_BOUND_MS)) {
      unsettled.push(`owner pid ${owner.pid} stdio close was not observed`);
    }
    owner.stdin?.destroy();
  }
  // Sockets and the listener settle here, independently of any process probing.
  for (const socket of fixture.sockets) socket.destroy();
  fixture.sockets.clear();
  if (fixture.origin) {
    const origin = fixture.origin;
    const closed = settlesWithin(() => new Promise<void>(resolve => { origin.close(() => resolve()); }), FIXTURE_RESOURCE_BOUND_MS);
    if (fixture.originListening) {
      const receipt = fixture.originClosed;
      if (!await closed) unsettled.push("origin listener close did not settle");
      else if (!receipt || !await settlesWithin(() => receipt, FIXTURE_RESOURCE_BOUND_MS)) {
        unsettled.push("origin listener close was not observed");
      }
    } else if (!await closed) {
      // It never bound a port, so the close callback is the only receipt there is.
      unsettled.push("origin server close did not settle before it ever listened");
    }
  }
  if (fixture.owned.length > 0) {
    const recorded = process.platform === "win32"
      ? await stillHeld(fixture.owned, FIXTURE_RESOURCE_BOUND_MS) : [...fixture.owned];
    if (recorded.length === 0) return unsettled;
    const first = await verifyOwned(recorded.map(entry => entry.pid), FIXTURE_RESOURCE_BOUND_MS * 5);
    // A snapshot that could not be read stays visible as an unsettled resource.
    if (!first.observed) unsettled.push(`owned process table unreadable before fallback: ${first.reason}`);
    // Windows rechecks creation identity on the very handle it signals, so a
    // failed snapshot never disables that check: the recorded PID-and-creation
    // identities are the candidates, and an unconfirmed one is never touched.
    // POSIX has no such identity-bound termination, so an unreadable table there
    // still signals nothing.
    const candidates = first.observed
      ? recorded.filter(entry => isSameProcess(first.entries, entry))
      : process.platform === "win32" ? recorded : [];
    if (candidates.length > 0) {
      const refusals = await terminateRecorded(candidates, FIXTURE_RESOURCE_BOUND_MS * 5);
      // Windows refuses to end a process that is already exiting. What counts is
      // whether it then goes.
      if (process.platform === "win32" && (await stillHeld(candidates, FIXTURE_RESOURCE_BOUND_MS * 5)).length === 0) return unsettled;
      unsettled.push(...refusals);
      const after = await verifyOwned(candidates.map(entry => entry.pid), FIXTURE_RESOURCE_BOUND_MS * 5);
      if (!after.observed) unsettled.push(`owned processes not re-observed after ending them: ${after.reason}`);
      else {
        const survivors = candidates.filter(entry => isSameProcess(after.entries, entry));
        if (survivors.length > 0) unsettled.push(`owned processes remain: ${survivors.map(entry => entry.pid).join(",")}`);
      }
    }
  }
  return unsettled;
}

for (const mode of ["shutdown", "idle", "SIGKILL", "acquisition-SIGKILL"] as const) {
  test(`real manager owned Chromium and broker disappear after ${mode}`, { timeout: 120_000 }, async (t) => {
    const sockets = new Set<net.Socket>();
    let owner: ChildProcess | undefined;
    let origin: ReturnType<typeof createServer> | undefined;
    let originListening = false;
    let originClosed: Promise<void> | undefined;
    let stdio: Promise<void> | undefined;
    let closeBrowsers: (() => Promise<boolean>) | undefined;
    let owned: ProcessEntry[] = [];
    let output = "";
    let bodyFailed = false;
    // Every resource is registered before it can fail, so the settlement below
    // runs — and settles — no matter where the fixture stops.
    try {
      origin = createServer((request, response) => {
        if (request.url === "/stream") {
          response.writeHead(200, { "content-type": "text/plain" });
          response.write("owned streaming response\n");
          return;
        }
        response.writeHead(200, { "content-type": "text/html" });
        response.end('<title>Owned lifecycle fixture</title><script>fetch("/stream")</script>');
      });
      originClosed = new Promise<void>(resolve => origin!.once("close", () => resolve()));
      origin.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
      origin.listen(0, "127.0.0.1");
      await once(origin, "listening");
      originListening = true;
      const port = (origin.address() as net.AddressInfo).port;
      owner = spawn(process.execPath, ["--input-type=module", "-e", `
        import { InteractiveBrowserManager } from './dist-test/src/web/interactive-browser.js';
        import { prepareOwnedBrowser } from './dist-test/src/web/browser-owned-process.js';
        import { normalizeConfig } from './dist-test/src/config.js';
        import net from 'node:net';
        import { createInterface } from 'node:readline';
        import { chromium } from 'playwright';
        let now = 0;
        // This fixture retains every browser the owner launches, so it can end
        // them on its own control path even when the test-side ownership probe
        // never succeeded — including during acquisition.
        const launched = [];
        // Set once teardown starts: a launch that begins now must never proceed,
        // and one already in flight is awaited by the close path below.
        let closingBrowsers = false;
        const manager = new InteractiveBrowserManager(normalizeConfig({}).web.fetch, {
          now: () => now,
          // Mirrors the manager's own default dependency, keeping the owned
          // process bridge. The launch promise and the captured end operations
          // are retained BEFORE the bridge is installed, so a browser that is
          // still launching or only half prepared can still be ended, and an
          // acknowledgement can mean completed cleanup rather than attempted.
          launch: async options => {
            if (closingBrowsers) return await new Promise(() => {});
            const pending = chromium.launch(options).then(raw => {
              const processOwner = raw._connection.toImpl(raw).options.browserProcess;
              return { raw, kill: processOwner.kill.bind(processOwner), close: raw.close.bind(raw) };
            });
            launched.push(pending);
            const { raw } = await pending;
            if (closingBrowsers) return await new Promise(() => {});
            const browser = await prepareOwnedBrowser(raw);
            if (${JSON.stringify(mode)} === 'acquisition-SIGKILL') {
              console.log('READY');
              return await new Promise(() => {});
            }
            return browser;
          },
          resolveHostname: async () => ['93.184.216.34'],
          brokerDial: (_host, port) => net.connect({host:'127.0.0.1',port}),
        });
        let opened;
        let ready = false;
        // Framed commands, registered before the first launch so the fixture
        // reaches this control path during acquisition as well as after a session
        // opened. Stdin is a byte stream: a split or coalesced read must never
        // silently discard a command, so lines — not chunks — are the protocol.
        createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async line => {
          if (line === 'close-browsers') {
            closingBrowsers = true;
            // Await every launch, including one still in flight, and end each
            // browser through the captured operations. Both operations must
            // settle before any receipt is sent, so the parent never ends the
            // owner while force cleanup is still pending. Only a fully completed
            // set is acknowledged; anything else says cleanup is unconfirmed.
            const results = await Promise.allSettled(launched.map(async pending => {
              const { kill, close } = await pending;
              const operations = await Promise.allSettled([Promise.resolve().then(kill), Promise.resolve().then(close)]);
              if (operations.some(result => result.status === 'rejected')) {
                throw new Error('owned browser cleanup was not confirmed');
              }
            }));
            console.log(results.every(result => result.status === 'fulfilled') ? 'BROWSERS_CLOSED' : 'BROWSERS_CLOSE_FAILED');
            return;
          }
          if (!ready || closingBrowsers) return;
          if (line === 'exit') {
            await manager.shutdown();
            process.exit(0);
          }
          // Only the recognized lifecycle command reaches teardown; anything
          // else must never be mistaken for one.
          if (line !== 'shutdown') return;
          if (${JSON.stringify(mode)} === 'idle') {
            const config = normalizeConfig({}).web.fetch;
            manager.updateConfig(config, 'ask', 1);
            const activity = [
              () => manager.console(opened.session, opened.tab),
              () => manager.network(opened.session, opened.tab),
              () => manager.tabs(opened.session, 'list'),
              () => manager.snapshot(opened.session, opened.tab, 1000),
              () => manager.fill(opened.session, opened.tab, 'invalid', 'value').catch(() => {}),
              () => manager.press(opened.session, opened.tab, 'invalid', 'invalid-key').catch(() => {}),
              () => manager.open('http://public.test:${port}/').catch(() => {}),
            ];
            for (const call of activity) {
              now += 50_000;
              await call();
              now += 59_999;
              manager.updateConfig(config, 'ask', 1);
              await new Promise(resolve => setTimeout(resolve, 10));
              if (manager.activeSessionCount() !== 1) throw new Error('tool activity failed to renew');
            }
            now += 1;
            manager.updateConfig(config, 'ask', 1);
            await new Promise(resolve => setTimeout(resolve, 20));
            const closed = await manager.close(opened.session);
            if (!closed.closure.message.includes('expired')) throw new Error('expiry reason missing');
            try { await manager.snapshot(opened.session, opened.tab, 1000); throw new Error('resurrected'); }
            catch (error) { if (!/expired.*BrowserOpen/s.test(error.message)) throw error; }
          }
          // Idle must prove expiry cleanup itself, not a subsequent shutdown.
          if (${JSON.stringify(mode)} !== 'idle') await manager.shutdown();
          console.log('CLEANED');
        });
        opened = await manager.open('http://public.test:${port}/');
        ready = true;
        console.log('READY');
      `], { stdio: ["pipe", "pipe", "pipe"] });
      // A write that loses its owner is teardown, not a fixture failure.
      owner.stdin?.once("error", () => undefined);
      owner.stdout?.on("data", data => { output += data; });
      owner.stderr?.on("data", data => { output += data; });
      const exited = once(owner, "exit");
      // Never an unhandled rejection on a path that stops before awaiting it.
      exited.catch(() => undefined);
      // Registered at creation, so cleanup below never waits for a `close` that
      // already happened while the fixture was still asserting.
      const ownerProcess = owner;
      stdio = new Promise<void>(resolve => {
        let open = 2;
        const settled = () => { open -= 1; if (open === 0) resolve(); };
        ownerProcess.stdout?.once("close", settled);
        ownerProcess.stderr?.once("close", settled);
      });
      // Ask the live owner to close every browser it launched, and accept only
      // its own receipt of completed cleanup. Used on any path that leaves the
      // owner alive; a failure receipt, a dead owner, and a missing receipt
      // inside the bound are all reported as unconfirmed, never as settled.
      closeBrowsers = async (): Promise<boolean> => {
        const from = output.length;
        ownerProcess.stdin?.write("close-browsers\n");
        const closeDeadline = Date.now() + FIXTURE_BROWSER_CLOSE_BOUND_MS;
        while (Date.now() < closeDeadline) {
          const receipt = output.slice(from);
          if (receipt.includes("BROWSERS_CLOSED")) return true;
          if (receipt.includes("BROWSERS_CLOSE_FAILED")
            || ownerProcess.exitCode !== null || ownerProcess.signalCode !== null) return false;
          await pause(25);
        }
        return false;
      };
      const rootPid = owner.pid!;
      const deadline = Date.now() + 30_000;
      while (!output.includes("READY") && owner.exitCode === null && Date.now() < deadline) await pause(50);
      assert.match(output, /READY/);
      // Creation order authenticates links below the root, so the root is
      // authenticated by this fixture's own handle: its PID is only ours while
      // the retained owner reports itself live.
      assert.ok(owner.exitCode === null && owner.signalCode === null,
        "the owner is live before discovery, so its PID is still this fixture's");
      const table = await discoverOwned(rootPid, true);
      if (!table.observed) assert.fail(`owned process table unreadable: ${table.reason}`);
      assert.ok(owner.exitCode === null && owner.signalCode === null,
        "the owner remained live during discovery, so the recorded tree is still this fixture's");
      const parents = new Set([rootPid]);
      for (let added = true; added;) {
        added = false;
        for (const entry of table.entries) if (parents.has(entry.parent) && !parents.has(entry.pid)) {
          parents.add(entry.pid); owned.push(entry); added = true;
        }
      }
      const browser = owned.find(entry => entry.parent === rootPid && /--remote-debugging-pipe/.test(entry.command));
      assert.ok(browser, `OS parent identity proves this manager owns Chromium (${table.entries.length} observed)`);
      const brokerPort = Number(browser.command.match(/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
      assert.ok(brokerPort, "owned Chromium identifies the broker listener");
      t.diagnostic(`Verified owner PID ${rootPid}, Chromium PID ${browser.pid}, owned descendant PIDs ${owned.map(p => p.pid).join(",")}`);
      if (mode !== "acquisition-SIGKILL") assert.ok(sockets.size > 0, "fixture has live broker upstream sockets before teardown");
      const killed = mode.endsWith("SIGKILL");
      const waitForExit = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            exited,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error("owner exit timed out")), FIXTURE_OWNER_EXIT_BOUND_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const assertOwnerAlive = () => {
        assert.equal(owner!.exitCode, null, output);
        assert.equal(owner!.signalCode, null, output);
        if (process.platform === "win32") {
          // Non-signalling OS liveness for this fixture's own child: the child
          // handle plus the two assertions above already bind that PID to it,
          // and a bounded query child per 20ms poll proves nothing extra.
          process.kill(rootPid, 0);
          return;
        }
        const current = posixProcesses();
        assert.ok(current.some(entry => entry.pid === rootPid), "owner remains alive during cleanup verification");
      };
      let cleanupStarted = Date.now();
      if (!killed) {
        owner.stdin!.write("shutdown\n");
        const completionDeadline = cleanupStarted + CLEANUP_BOUND_MS;
        while (!output.includes("CLEANED") && Date.now() < completionDeadline) {
          assertOwnerAlive();
          await pause(20);
        }
        assert.match(output, /CLEANED/, "manager cleanup completes without owner exit");
        assertOwnerAlive();
      } else {
        // The intentional abrupt signal is guarded on the same live handle, so a
        // PID this fixture no longer owns is never signalled.
        assertOwnerAlive();
        owner.kill("SIGKILL");
        const [, signal] = await waitForExit();
        assert.equal(signal, "SIGKILL");
        cleanupStarted = Date.now();
      }
      const cleanupDeadline = cleanupStarted + CLEANUP_BOUND_MS;
      let remaining = owned;
      let unreadable: string | undefined;
      let proven = false;
      do {
        // The query child gets only the remaining deadline, and a result that
        // could only land after it proves nothing about this cleanup window.
        const budget = cleanupDeadline - Date.now();
        if (budget <= 0) break;
        if (process.platform === "win32") {
          remaining = remaining.filter(entry => !pidIsFree(entry.pid));
          if (!remaining.length) {
            if (!sockets.size) { unreadable = undefined; proven = true; break; }
            await pause(20);
            continue;
          }
          // Ordinary exits finish within moments; only a PID still held later
          // needs the identity query, which can take seconds to start.
          if (budget > CLEANUP_BOUND_MS / 2) { await pause(20); continue; }
        }
        const current = await verifyOwned(owned.map(entry => entry.pid), budget);
        if (Date.now() >= cleanupDeadline) {
          unreadable = `observation of ${current.observed ? "the table" : `a failed table (${current.reason})`} landed after the cleanup bound`;
          break;
        }
        if (!current.observed) {
          // An unreadable table never retires a recorded process.
          unreadable = current.reason;
          await pause(50);
          continue;
        }
        unreadable = undefined;
        remaining = owned.filter(entry => isSameProcess(current.entries, entry));
        if (!remaining.length && !sockets.size) { proven = true; break; }
        await pause(50);
      } while (Date.now() < cleanupDeadline);
      assert.equal(unreadable, undefined, `owned process table was not usable inside the cleanup bound: ${unreadable}`);
      assert.ok(proven, `owned processes and upstream sockets were not proven absent inside the cleanup bound; remaining ${remaining.map(entry => entry.pid).join(",")}`);
      assert.deepEqual(remaining, [], "OS process disappearance, not Playwright disconnect");
      assert.equal(sockets.size, 0, "broker upstream sockets closed");
      t.diagnostic(`Owned OS processes and upstream sockets absent within ${Date.now() - cleanupStarted}ms of ${killed ? "owner exit" : "cleanup request, with owner alive"}`);
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(brokerPort, "127.0.0.1");
        socket.setTimeout(1_000, () => { socket.destroy(); reject(new Error("listener probe timed out")); });
        socket.on("connect", () => { socket.destroy(); reject(new Error("broker listener survived")); });
        socket.on("error", (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED" ? resolve() : reject(error));
      });
      if (!killed) {
        assertOwnerAlive();
        assert.ok(Date.now() <= cleanupDeadline, "graceful resource verification completes within the cleanup bound");
        // Only now may parent-disconnect cleanup become possible.
        owner.stdin!.write("exit\n");
        const [code, signal] = await waitForExit();
        assert.equal(code, 0, output);
        assert.equal(signal, null, output);
      }
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      const problems = await settleFixture({
        owner,
        stdio,
        closeBrowsers,
        owned,
        sockets,
        origin,
        originClosed,
        originListening,
      });
      for (const problem of problems) t.diagnostic(problem);
      // A case that passed its own assertions still has to prove it left
      // nothing behind; a body failure keeps its own cause as the reported one.
      if (!bodyFailed) assert.deepEqual(problems, [], "fixture resources were not confirmed settled");
    }
  });
}
