/**
 * Native Windows self-checks for the per-case ownership teardown shared by the
 * marked Claude relay proofs (#918): an open named-pipe connection is joined
 * before teardown completes, and a case canceled while broker setup is still
 * pending refuses new work and closes the late listener. Those two checks
 * involve no fixture root, store call, or relay launch: each drives the case's
 * own teardown directly and also registers it with node:test as a fallback.
 *
 * Follow-up regressions (#918 review):
 *
 * - The MCP relay's Windows argv shutdown stops waiting for an in-flight route
 *   read at the read's deadline plus a short grace, so the relay returning is
 *   not file settlement. With the production default reader unchanged and
 *   only its real seed handle's close parked (test-only instrumentation), the
 *   relay returns while that close is outstanding, and teardown keeps the
 *   fixture until the subprocess closes naturally after the release.
 * - Under the real scratch wrapper (scripts/test-scratch.cjs) with
 *   LOCALAPPDATA removed, both fixture families select the wrapper's own
 *   temporary directory as their fallback parent. A synthetic unconfirmed
 *   cleanup in either family keeps its scratch refusal, so the wrapper fails
 *   and the synthetic sentinel survives; a clean run resolves every refusal
 *   and the wrapper removes its invocation root. Each wrapped run uses a base
 *   this check allocates exclusively and removes only after the wrapper closed
 *   and the driver positively reported its subprocesses closed, removing just
 *   the exact identity-checked invocation root it reported. A route-store case
 *   whose timed-out body is still running keeps its root and refusal too: its
 *   teardown joins the body under the bounded settlement wait.
 *
 * Fixture contract and the acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-hook-relay";
import {
  ACK, NativeRelayCase, SESSION_START, compiled, credentials, native, pipeName, relayEnvironment, seedFile,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";
import { killProcessAndWait, waitForProcessClose } from "./helpers/owned-fixture-root";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";

shareWindowsAclHelper();

const { REFUSAL_DIR, signalCleanupRefusal } = createRequire(__filename)(
  resolve(__dirname, "../../scripts/test-scratch-refusal.cjs"),
) as { REFUSAL_DIR: string; signalCleanupRefusal(reason?: string): () => void };
const WRAPPER = resolve(__dirname, "../../scripts/test-scratch.cjs");
const RELAY_DRIVER = join(__dirname, "session-host-native-claude-attach-route-windows-relay-native-support.js");
const STORE_DRIVER = join(__dirname, "helpers", "session-host-native-claude-attach-routing-store-windows-fixture.js");
/** The one synthetic sentinel both drivers write into their owned case root. */
const SENTINEL = "prg-synthetic-sentinel.txt";
const SENTINEL_CONTENT = "synthetic sentinel owned by this regression";
const RECOVERY = { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 };
/** Bound on one wrapped driver run, including a forced subprocess after its 10 s natural-close wait. */
const WRAPPED_RUN_MS = 180_000;

/** A case whose single teardown the check runs itself; node:test runs it only if the check did not. */
function detachedCase(t: TestContext): { relayCase: NativeRelayCase; diagnostics: string[]; teardown: () => Promise<void> } {
  const hooks: Array<() => void | Promise<void>> = [];
  const diagnostics: string[] = [];
  const relayCase = new NativeRelayCase({ after: (fn) => { hooks.push(fn); }, diagnostic: (line) => { diagnostics.push(line); } });
  assert.equal(hooks.length, 1, "the case registers exactly one teardown at construction");
  let running: Promise<void> | undefined;
  // Called synchronously, so the case is marked closing before anything else runs.
  const teardown = (): Promise<void> => (running ??= Promise.resolve(hooks[0]!()));
  t.after(() => teardown());
  return { relayCase, diagnostics, teardown };
}

/**
 * Resolves on connect and rejects on the connection's error. The socket's close
 * is bound before use, and a bounded destroy-and-join fallback is registered
 * before the caller can await or assert anything, so an unexpected connection
 * that fails an assertion is still confirmed closed.
 */
function dial(t: TestContext, pipe: string): { socket: net.Socket; connected: Promise<void>; closed: Promise<void> } {
  const socket = net.createConnection({ path: pipe });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const connected = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.on("error", () => undefined);
  t.after(async () => {
    socket.destroy();
    assert.equal(await waitForProcessClose(closed), true, `probe socket did not close: ${pipe}`);
  });
  return { socket, connected, closed };
}

test("native relay case teardown joins an open broker connection before it completes", native, async (t) => {
  const { relayCase, diagnostics, teardown } = detachedCase(t);
  const pipe = pipeName();
  const broker = await relayCase.broker(pipe, ACK);
  const client = dial(t, pipe);
  await client.connected;
  // The broker's answer proves it accepted this connection, which stays open.
  const answered = new Promise<Buffer>((resolve) => client.socket.once("data", resolve));
  client.socket.write('{"probe":true}\n');
  assert.deepEqual(await answered, ACK);
  assert.equal(broker.connections, 1);
  assert.deepEqual(broker.lines, ['{"probe":true}']);

  await teardown();
  assert.deepEqual(diagnostics, [], "every owned resource confirmed closed; no root was owned");
  assert.equal(await waitForProcessClose(client.closed), true, "the client observed the broker closing its connection");
  const late = dial(t, pipe);
  await assert.rejects(late.connected, "the broker's pipe no longer accepts connections");
  assert.equal(await waitForProcessClose(late.closed), true);
  await assert.rejects(relayCase.broker(pipeName(), ACK), /tearing down/u);
});

test("a canceled native relay case refuses new work and closes a broker whose listen was pending", native, async (t) => {
  const { relayCase, diagnostics, teardown } = detachedCase(t);
  const pipe = pipeName();
  const pending = relayCase.broker(pipe, ACK);
  // Cancellation begins before the broker's listen settles.
  const tearing = teardown();
  await assert.rejects(pending, /tearing down/u);
  await tearing;
  assert.deepEqual(diagnostics, [], "the late listener confirmed closed");
  const late = dial(t, pipe);
  await assert.rejects(late.connected, "the late listener was closed, not leaked");
  assert.equal(await waitForProcessClose(late.closed), true);
  await assert.rejects(relayCase.runChild([compiled("native-hook-relay")], relayEnvironment(), SESSION_START), /tearing down/u);
  await assert.rejects(relayCase.stateRoot(), /tearing down/u);
  await assert.rejects(relayCase.createdSeed("unused-state-root"), /tearing down/u);
  assert.throws(() => relayCase.mcpRelay({ argv: [], env: {}, recovery: RECOVERY }), /tearing down/u);
});

test("native relay case teardown keeps the fixture while the default reader's parked seed close outlives the MCP relay's return", native, async (t) => {
  const { relayCase, diagnostics, teardown } = detachedCase(t);
  const stateRoot = await relayCase.stateRoot();
  const seed = await relayCase.createdSeed(stateRoot);
  await relayCase.publish(stateRoot, seed, credentials(), 1);
  const relay = relayCase.mcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], env: {}, recovery: RECOVERY,
    instrumentation: { parkRouteReadClose: true },
  });
  assert.equal(await waitForProcessClose(relay.parked), true, "the default reader's real seed handle reached its close");
  relay.end();
  const { outcome, dials, outstandingRouteReadCloses } = await relay.result;
  assert.equal(outcome.status, "ended", "the relay returned");
  assert.equal(outstandingRouteReadCloses, 1, "the real handle's close was still parked when the relay returned");
  assert.deepEqual(dials, [], "a read that never finished dials nothing");

  let finished = false;
  const tearing = teardown().finally(() => { finished = true; });
  tearing.catch(() => undefined);
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
  assert.equal(finished, false, "teardown waits for positive settlement instead of completing");
  assert.equal(existsSync(seedFile(stateRoot, seed)), true, "the fixture remains while the real handle's close is parked");
  assert.deepEqual(diagnostics, [], "nothing was removed or retained yet");
  relay.release();
  await tearing;
  assert.deepEqual(diagnostics, ["owned fixture root removed"], "removal followed the subprocess's natural close");
  assert.equal(existsSync(dirname(stateRoot)), false);
});

interface WrappedRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The wrapper's reported invocation root (its own spelling). */
  readonly scratch: string;
  /** The driver's owned case root. */
  readonly root: string;
}

/** One `KEY=value` line the driver printed. */
function reported(run: { stdout: string; stderr: string }, key: string): string {
  const value = new RegExp(`^${key}=(.*)$`, "mu").exec(run.stdout)?.[1];
  assert.ok(value !== undefined, `driver must report ${key}; stdout=${run.stdout} stderr=${run.stderr}`);
  return value.trimEnd();
}

/**
 * Runs one synthetic driver under the real scratch wrapper with LOCALAPPDATA
 * removed, so the fixture's fallback parent is the wrapper's temporary
 * directory, and checks that the case root was allocated there. The wrapper's
 * temporary base is allocated exclusively by this check (outside any enclosing
 * invocation root) with its own scratch refusal registered first; `inspect`
 * runs while the wrapper's result is still on disk.
 *
 * Cleanup is gated on positive evidence, never on the wrapper's close alone: the
 * wrapper exited with a status (not a signal), it reported its invocation root
 * directly beneath this base, the driver ran there and reported that root's
 * identity, the case root lay beneath it, the driver reported every
 * subprocess it started as observed closed, the wrapper itself announced the
 * scenario's decision (retained for a fixture refusal, or removed) for that
 * exact root against its own creation receipt, and the scenario's checks
 * passed. Only then, with the base's identity and canonical path checked
 * before its entries are read, does `retain` remove exactly the verified
 * invocation root (identity and canonical path revalidated) and `clean`
 * require an already empty base, after which the empty base is removed
 * nonrecursively and its refusal resolved. Without full authorization the
 * base, anything in it, and its refusal are retained — an empty base too.
 */
async function wrappedDriver(
  t: TestContext, driver: string, scenario: "clean" | "retain" | "held-body", inspect: (run: WrappedRun) => void,
): Promise<void> {
  /** Every scenario but `clean` must end with the wrapper retaining its root for a fixture refusal. */
  const retains = scenario !== "clean";
  const parent = retainedFixtureBase();
  const resolveBaseRefusal = signalCleanupRefusal(`wrapped fallback-temp regression base pending beneath ${parent}`);
  const base = mkdtempSync(join(parent, "prg-wrap-"));
  const receipt = lstatSync(base, { bigint: true });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    // NODE_TEST_CONTEXT would make a driver's own node:test run report in this
    // runner's child protocol instead of plain text.
    .filter(([name]) => !["LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "NODE_TEST_CONTEXT"].includes(name.toUpperCase())));
  Object.assign(env, { TEMP: base, TMP: base, TMPDIR: base });
  const child = spawn(process.execPath, [WRAPPER, "--", process.execPath, driver, "wrapped-case", scenario, SENTINEL, SENTINEL_CONTENT], {
    cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false,
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveClose) => child.once("close", (code, signal) => resolveClose({ code, signal })),
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  if (!(await waitForProcessClose(closed, WRAPPED_RUN_MS))) {
    const forced = await killProcessAndWait(child, closed);
    t.diagnostic(`wrapped ${scenario} run did not close (${forced ? "forced" : "unconfirmed"}); base and refusal retained: ${base}`);
    assert.fail(`the wrapped ${scenario} driver did not close within ${WRAPPED_RUN_MS} ms; stdout=${stdout} stderr=${stderr}`);
  }
  const { code: status, signal } = await closed;
  const assertBaseOwned = (): void => {
    const current = lstatSync(base, { bigint: true });
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.dev === receipt.dev
      && current.ino === receipt.ino && realpathSync(base) === base, "the regression base changed identity or canonical path");
  };
  const assertScratchOwned = (scratch: string, scratchId: string): void => {
    const invocation = lstatSync(scratch, { bigint: true });
    assert.ok(invocation.isDirectory() && !invocation.isSymbolicLink() && `${invocation.dev}:${invocation.ino}` === scratchId
      && realpathSync(scratch) === scratch, "the reported invocation root changed identity or canonical path");
  };
  let primary: unknown;
  /** Set only after every ownership, wrapper-decision, settlement, and scenario check passed. */
  let owned: { readonly scratch: string; readonly scratchId: string } | undefined;
  try {
    assert.ok(status !== null && signal === null, `the wrapper exited with a status, not a signal (status ${status}, signal ${signal})`);
    assertBaseOwned();
    const scratch = /^test-scratch: invocation root: (.+)$/mu.exec(stderr)?.[1]?.trimEnd();
    assert.ok(scratch !== undefined, `the wrapper reports its invocation root; stderr=${stderr}`);
    assert.equal(dirname(scratch), realpathSync(base), "the wrapper allocated beneath this check's own base");
    assert.equal(reported({ stdout, stderr }, "SCRATCH"), scratch, "the driver ran inside that invocation root");
    const scratchId = reported({ stdout, stderr }, "SCRATCH_ID");
    const root = reported({ stdout, stderr }, "ROOT");
    // The fixture spells its parent with the native canonical path.
    assert.equal(dirname(root), join(realpathSync.native(base), basename(scratch)), "the fixture used the fallback temporary parent");
    assert.equal(reported({ stdout, stderr }, "DESCENDANTS"), "settled", "every subprocess the driver started was observed closed");
    // The wrapper's own decision, made against its creation receipt: only the
    // wrapper can say it still owned the root it retained or removed.
    const decision = retains ? "a test fixture refused cleanup; retained invocation root" : "removed invocation root";
    assert.ok(stderr.split(/\r?\n/u).includes(`test-scratch: ${decision}: ${scratch}`), `the wrapper decided: ${decision}; stderr=${stderr}`);
    if (retains) assertScratchOwned(scratch, scratchId);
    inspect({ status, stdout, stderr, scratch, root });
    owned = { scratch, scratchId };
  } catch (error) {
    primary = error;
  }
  // Cleanup only with full authorization; otherwise the base, anything in it,
  // and the base's refusal are retained (an empty base included).
  let refusal: string | undefined;
  try {
    if (owned === undefined) {
      refusal = "ownership, the wrapper's decision, or settlement of the wrapped run is unconfirmed";
    } else {
      assertBaseOwned();
      const entries = readdirSync(base);
      if (retains) {
        assert.deepEqual(entries, [basename(owned.scratch)], "only the verified invocation root may remain");
        assertScratchOwned(owned.scratch, owned.scratchId);
        rmSync(owned.scratch, { recursive: true, force: false });
      } else {
        assert.deepEqual(entries, [], "the wrapper removed its invocation root");
      }
      assertBaseOwned();
      rmdirSync(base);
      assert.equal(lstatSync(base, { throwIfNoEntry: false }), undefined, "the regression base was removed");
      resolveBaseRefusal();
    }
  } catch (error) {
    refusal = `the regression base could not be verified or removed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (refusal !== undefined) t.diagnostic(`${refusal}; base and refusal retained: ${base}`);
  if (primary !== undefined) throw primary;
  if (refusal !== undefined) assert.fail(`${refusal}: ${base}`);
}

function assertRetained(run: WrappedRun): void {
  assert.notEqual(run.status, 0, "the wrapped run fails");
  assert.ok(run.stderr.includes(`a test fixture refused cleanup; retained invocation root: ${run.scratch}`), run.stderr);
  assert.ok(readdirSync(join(run.scratch, REFUSAL_DIR)).length > 0, "an unresolved refusal entry remains");
  assert.equal(readFileSync(join(run.root, SENTINEL), "utf8"), SENTINEL_CONTENT, "the synthetic sentinel survived");
}

function assertRemoved(run: WrappedRun): void {
  assert.equal(run.status, 0, `the wrapped run succeeds; stdout=${run.stdout} stderr=${run.stderr}`);
  assert.ok(run.stderr.includes(`removed invocation root: ${run.scratch}`), run.stderr);
  assert.equal(existsSync(run.scratch), false, "every refusal resolved, so the wrapper removed its invocation root");
}

test("a wrapped fallback-temp relay case whose MCP subprocess never settles keeps its refusal and synthetic sentinel", native, async (t) => {
  await wrappedDriver(t, RELAY_DRIVER, "retain", (run) => {
    assert.equal(reported(run, "OUTCOME"), "ended");
    assert.equal(reported(run, "OUTSTANDING"), "1", "the relay returned with the real close parked");
    assert.match(reported(run, "TEARDOWN_REFUSED"), /did not close naturally \(forced\)/u, "the forced close itself was confirmed");
    assert.match(reported(run, "DIAGNOSTICS"), /owned fixture root retained/u);
    assertRetained(run);
  });
});

test("a wrapped fallback-temp route-store case with an ambiguous nested fixture directory keeps its refusal and synthetic sentinel", native, async (t) => {
  await wrappedDriver(t, STORE_DRIVER, "retain", (run) => {
    assert.match(reported(run, "FIXTURE_REFUSED"), /existing/u);
    assert.equal(reported(run, "ROOT_PRESENT"), "true");
    assertRetained(run);
  });
});

test("a wrapped fallback-temp route-store case whose timed-out body is still running keeps its root, refusal, and synthetic sentinel", native, async (t) => {
  await wrappedDriver(t, STORE_DRIVER, "held-body", (run) => {
    assert.equal(reported(run, "BODY_HELD"), "true", "the body was still pending when node:test timed it out");
    // The root's teardown started after the timeout and, with the body still
    // pending, spent its whole bounded settlement wait (10 s) before refusing.
    const waited = Number(reported(run, "EXIT_MS")) - Number(reported(run, "TEARDOWN_STARTED_MS"));
    assert.ok(waited >= 9_000, `teardown waited on the pending body before refusing (${Math.round(waited)} ms); stdout=${run.stdout}`);
    assert.equal(reported(run, "ROOT_PRESENT"), "true", "the root was not removed while the body was pending");
    assertRetained(run);
  });
});

test("wrapped fallback-temp relay and route-store cases resolve their refusals after confirmed cleanup", native, async (t) => {
  await wrappedDriver(t, RELAY_DRIVER, "clean", (run) => {
    assert.equal(reported(run, "OUTCOME"), "ended");
    assert.equal(reported(run, "DIALS"), "0");
    assert.equal(reported(run, "TEARDOWN"), "confirmed");
    assertRemoved(run);
  });
  await wrappedDriver(t, STORE_DRIVER, "clean", (run) => {
    assert.equal(reported(run, "ROOT_PRESENT"), "false");
    assertRemoved(run);
  });
});
