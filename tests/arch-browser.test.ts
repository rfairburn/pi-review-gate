import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserFailureError,
  BrowserIdleExpiredError,
  BrowserRecoveryError,
  BrowserSessionClosedError,
  BrowserWaitCancellationError,
  BrowserWaitFailureError,
} from "../src/web/browser-errors";
import { operationWork } from "../src/web/browser-operations";
import { BrowserSessionLifecycle, type OwnedBrowserSession } from "../src/web/browser-session-lifecycle";
import type { EgressSummary } from "../src/web/egress-broker";

// Direct tests of the browser session lifetime owner with fake resources. Every
// wait is either a settled promise, an explicit deferred, or a mocked timer.

const SUMMARY: EgressSummary = { ledger: [], omissions: [], omissionsDropped: 0, budgetAborts: 2, refusals: 3 };
const BOUND_MS = 60_000;
const MINUTE_MS = 60_000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

/** Let every already-runnable promise continuation finish. */
const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Reject with the signal's reason once it aborts. */
const untilAborted = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

/** Read the live view afresh; strict assertions would otherwise narrow it for good. */
const hasEnded = (session: OwnedBrowserSession) =>
  session.life.fatalError !== undefined || session.life.teardown !== undefined;

function fixture(options: { maxActions?: number | null } = {}) {
  let serial = 0;
  const state = {
    now: 0,
    connected: true,
    shutdowns: 0,
    cleanups: [] as string[],
    onRetire: (_session: OwnedBrowserSession): void => undefined,
    cleanup: async (_session: OwnedBrowserSession): Promise<EgressSummary> => SUMMARY,
    onClock: (): void => undefined,
  };
  const lifecycle = new BrowserSessionLifecycle<OwnedBrowserSession>(
    { actionMs: BOUND_MS, cleanupMs: BOUND_MS, navigationMs: BOUND_MS, maxActions: options.maxActions ?? null },
    {
      retire: (session) => state.onRetire(session),
      cleanup: (session) => {
        state.cleanups.push(session.handle);
        return state.cleanup(session);
      },
      receipt: (_session, summary) => ({
        connections: summary.ledger.length,
        ledgerDropped: 0,
        capacityRefusals: 0,
        budgetAborts: summary.budgetAborts,
        refusals: summary.refusals,
      }),
      connected: () => state.connected,
      protect: (value) => value,
      onShutdown: () => { state.shutdowns += 1; },
      now: () => { state.onClock(); return state.now; },
      sessionNonce: () => `nonce_${++serial}`,
    },
  );
  const reserve = (signal?: AbortSignal) => {
    const opening = lifecycle.reserve(signal);
    const session = opening.bind(({ handle, life }): OwnedBrowserSession => ({
      handle,
      life,
      tabOwnership: {
        activeTab: () => "tab_1",
        ownedTabs: () => [{ handle: "tab_1" }],
      },
    }));
    return { opening, session };
  };
  const open = () => {
    const { opening, session } = reserve();
    opening.register(session, () => undefined);
    opening.ready(session);
    opening.settle();
    return session;
  };
  return { lifecycle, state, reserve, open };
}

test("one opening is reserved synchronously and its session refuses a duplicate", async () => {
  const { lifecycle, reserve } = fixture();
  const { opening, session } = reserve();
  assert.throws(() => lifecycle.reserve(), /already in progress/);
  assert.equal(lifecycle.ownedCount, 0, "a bound session is not resolvable before registration");

  const order: string[] = [];
  opening.register(session, (registered) => {
    order.push("reconcile");
    assert.equal(registered, session);
    assert.equal(lifecycle.owns(session), true, "settings saved from now on can reach the session");
  });
  assert.deepEqual(order, ["reconcile"]);
  await assert.rejects(lifecycle.run(session, undefined, async () => 1), /busy with another bounded operation/);
  opening.ready(session);
  opening.settle();

  assert.equal(await lifecycle.run(session, undefined, async () => 1), 1);
  assert.throws(() => lifecycle.reserve(), (error: unknown) => error instanceof BrowserRecoveryError
    && error.recovery.kind === "duplicate_open" && error.recovery.existingSession === session.handle);
  await lifecycle.close(session.handle);
  lifecycle.reserve().settle();
  await lifecycle.shutdown();
});

test("an opening that fails before binding releases its reservation", async () => {
  const { lifecycle, open } = fixture();
  const opening = lifecycle.reserve();
  assert.throws(() => opening.bind(() => { throw new Error("no browser"); }), /no browser/);
  opening.settle();
  assert.equal(lifecycle.require(open().handle).tabOwnership.activeTab(), "tab_1");
  await lifecycle.shutdown();
});

test("the idle lease starts only after the registration reconcile", async () => {
  const { lifecycle, state, reserve } = fixture();
  const { opening, session } = reserve();
  const order: string[] = [];
  state.onClock = () => { order.push("lease"); };
  opening.register(session, () => { order.push("reconcile"); });
  assert.deepEqual(order.slice(0, 2), ["reconcile", "lease"]);
  opening.settle();
  await lifecycle.shutdown();
});

test("a fatal error between bind and register ends the session under its own cause", async () => {
  const { lifecycle, state, reserve } = fixture();
  const { opening, session } = reserve();
  lifecycle.fail(session, new Error("Browser process disconnected unexpectedly; teardown started."));
  lifecycle.fail(session, new Error("a later failure"));
  assert.ok(session.life.fatalError instanceof BrowserFailureError);
  assert.equal(session.life.fatalError.category, "browser_process_failure");
  const closed = await session.life.teardown!;
  assert.deepEqual(closed.closure, {
    kind: "fatal_error",
    message: "Browser process disconnected unexpectedly; teardown started.",
    category: "browser_process_failure",
  });
  await opening.abandon(session, new Error("startup noticed the failure"));
  opening.settle();
  assert.deepEqual(state.cleanups, [session.handle], "the failure and the opening share one teardown");
  assert.throws(() => lifecycle.require(session.handle), BrowserSessionClosedError);
  await lifecycle.shutdown();
});

test("close publishes its reason before aborting the operation and waits for both", async () => {
  const { lifecycle, state, open } = fixture();
  const session = open();
  const cleanup = deferred<EgressSummary>();
  const release = deferred();
  state.cleanup = () => cleanup.promise;
  let teardownSeenByAbort = false;
  const running = lifecycle.run(session, undefined, async (signal) => {
    try { await untilAborted(signal); }
    finally {
      teardownSeenByAbort = session.life.teardown !== undefined && session.life.fatalError === undefined;
      await release.promise;
    }
  });
  const cancelled = assert.rejects(running, /cancelled by BrowserClose/);
  let closeSettled = false;
  const closing = lifecycle.close(session.handle).finally(() => { closeSettled = true; });
  cleanup.resolve(SUMMARY);
  await turn();
  assert.equal(teardownSeenByAbort, true);
  assert.equal(closeSettled, false, "close still owns the unsettled operation");
  release.resolve();
  const closed = await closing;
  await cancelled;
  assert.equal(closed.closure?.kind, "explicit_close");
  assert.equal(closed.alreadyClosed, false);
  assert.deepEqual(closed.broker, { connections: 0, ledgerDropped: 0, capacityRefusals: 0, budgetAborts: 2, refusals: 3 });
  assert.deepEqual(await lifecycle.close(session.handle), { ...closed, alreadyClosed: true });
  await lifecycle.shutdown();
});

test("close, a running operation, and shutdown share one teardown", async () => {
  const { lifecycle, state, open } = fixture();
  const session = open();
  const cleanup = deferred<EgressSummary>();
  state.cleanup = () => cleanup.promise;
  const cancelled = assert.rejects(lifecycle.run(session, undefined, untilAborted), /cancelled by BrowserClose/);
  const closing = lifecycle.close(session.handle);
  const shutdown = lifecycle.shutdown();
  assert.equal(state.shutdowns, 1, "authority is revoked as soon as shutdown begins");
  assert.throws(() => lifecycle.reserve(), /manager is shut down/);
  cleanup.resolve(SUMMARY);
  assert.equal((await closing).closure?.kind, "explicit_close");
  await cancelled;
  await shutdown;
  assert.deepEqual(state.cleanups, [session.handle]);
  assert.equal(lifecycle.ownedCount, 0);
  await assert.rejects(lifecycle.run(session, undefined, async () => 1), /manager is shut down/);
});

test("shutdown waits for an opening and tears down the session it registers late", async () => {
  const { lifecycle, reserve, state } = fixture();
  const { opening, session } = reserve();
  let settled = false;
  const shutdown = lifecycle.shutdown().finally(() => { settled = true; });
  assert.equal(opening.signal.aborted, true);
  await turn();
  assert.equal(settled, false);
  opening.register(session, () => undefined);
  opening.settle();
  await shutdown;
  assert.deepEqual(state.cleanups, [session.handle]);
  assert.equal((await session.life.teardown!).closure?.kind, "session_shutdown");
});

test("close events raised synchronously during teardown do not start another one", async () => {
  const { lifecycle, state, open } = fixture();
  const session = open();
  const observed: boolean[] = [];
  const reenter = (target: OwnedBrowserSession) => {
    observed.push(target.life.teardown !== undefined);
    lifecycle.fail(target, new Error("Last browser tab closed unexpectedly; teardown started."));
  };
  state.onRetire = reenter;
  state.cleanup = async (target) => { reenter(target); return SUMMARY; };
  const closed = await lifecycle.close(session.handle);
  assert.deepEqual(observed, [true, true], "teardown is published before any resource effect");
  assert.deepEqual(state.cleanups, [session.handle]);
  assert.equal(closed.closure?.kind, "explicit_close", "the first reason is kept");
  await lifecycle.shutdown();
});

test("an unconfirmed cleanup is retained, blocks new work, and fails shutdown permanently", async () => {
  const { lifecycle, state, open } = fixture();
  const session = open();
  const cause = new Error("browser tab remains open");
  state.cleanup = async () => { throw cause; };
  const body = new Error("capture failed");
  await assert.rejects(lifecycle.run(session, undefined, async () => { throw body; }, { fatal: () => true }),
    (error: unknown) => error instanceof BrowserRecoveryError && error.recovery.cleanup === "unconfirmed");

  let retained: unknown;
  assert.throws(() => lifecycle.require(session.handle), (error: unknown) => { retained = error; return true; });
  assert.ok(retained instanceof Error);
  assert.equal(retained.message, "Browser closure is unconfirmed: browser tab remains open Closure reason: capture failed");
  assert.equal(retained.cause, cause);
  await assert.rejects(lifecycle.close(session.handle), (error: unknown) => error === retained);
  assert.throws(() => lifecycle.reserve(), /manager is shut down/, "shutdown itself has not failed yet");

  let terminal: unknown;
  await assert.rejects(lifecycle.shutdown(), (error: unknown) => { terminal = error; return true; });
  assert.ok(terminal instanceof AggregateError);
  assert.deepEqual(terminal.errors, [retained]);
  assert.throws(() => lifecycle.reserve(), (error: unknown) => error === terminal);
  await assert.rejects(lifecycle.shutdown(), (error: unknown) => error === terminal);
});

test("resources left by a failed opening close the lifecycle before any session exists", async () => {
  const { lifecycle } = fixture();
  const opening = lifecycle.reserve();
  const first = new Error("late browser remains");
  opening.recordTeardownFailure(first);
  opening.recordTeardownFailure(new Error("second report"));
  opening.settle();
  assert.throws(() => lifecycle.reserve(), (error: unknown) => error instanceof Error
    && error.message === "Interactive browser shutdown could not confirm quiescence: late browser remains"
    && error.cause === first);
  await assert.rejects(lifecycle.shutdown(), /late browser remains/);
});

test("one operation holds the session and only admitted operations spend the budget", async () => {
  const { lifecycle, open } = fixture({ maxActions: 2 });
  const session = open();
  const release = lifecycle.holdForReplacement(session);
  assert.ok(typeof release === "function", "an idle session is held synchronously");
  await assert.rejects(lifecycle.run(session, undefined, async () => 1), /busy with another bounded operation/);
  release();

  const gate = deferred();
  const first = lifecycle.run(session, undefined, () => gate.promise);
  await assert.rejects(lifecycle.run(session, undefined, async () => 1), /busy with another bounded operation/);
  gate.resolve();
  await first;
  await lifecycle.run(session, undefined, async () => 2);
  let started = false;
  await assert.rejects(lifecycle.run(session, undefined, async () => { started = true; }),
    /^Error: Browser action limit \(2\) exhausted\.$/);
  assert.equal(started, false);
  assert.equal((await session.life.teardown!).closure?.message, "Browser action limit (2) exhausted.");
  await lifecycle.shutdown();
});

test("the operation policy decides which settled failures end the session", async () => {
  const { lifecycle, open } = fixture();
  const session = open();
  const failure = new Error("stale ref");
  const fail = async () => { throw failure; };
  await assert.rejects(lifecycle.run(session, undefined, fail), (error: unknown) => error === failure);
  await assert.rejects(lifecycle.run(session, undefined, fail, { fatal: () => false }), (error: unknown) => error === failure);
  assert.equal(hasEnded(session), false);
  await assert.rejects(lifecycle.run(session, undefined, fail, { fatal: (error) => error === failure }),
    (error: unknown) => error === failure);
  assert.equal(session.life.fatalError, failure, "an awaited containment keeps the operation's own error");
  assert.equal(lifecycle.ownedCount, 0);
  await lifecycle.shutdown();
});

test("a caller that aborted before admission never starts the body", async () => {
  const { lifecycle, open } = fixture();
  const session = open();
  const caller = new AbortController();
  caller.abort(new Error("escape"));
  let started = false;
  await assert.rejects(lifecycle.run(session, caller.signal, async () => { started = true; }),
    (error: unknown) => error instanceof BrowserRecoveryError
      && error.recovery.kind === "cancelled" && error.recovery.phase === "not_started");
  assert.equal(started, false);
  await lifecycle.shutdown();
});

test("a read-only observation cancelled by close claims no page effect", async () => {
  const { lifecycle, open } = fixture();
  const session = open();
  const cancelled = assert.rejects(lifecycle.run(session, undefined, untilAborted, { readOnly: true }),
    (error: unknown) => error instanceof BrowserWaitCancellationError && /no page effect occurred/.test(error.message));
  await lifecycle.close(session.handle);
  await cancelled;
  await lifecycle.shutdown();
});

test("a wait that loses its session stays a typed observation when containment is unconfirmed", async () => {
  const { lifecycle, state, open } = fixture();
  const session = open();
  state.cleanup = async () => { throw new Error("still open"); };
  const lost = new BrowserWaitFailureError("session_unavailable", "session lost");
  await assert.rejects(lifecycle.run(session, undefined, async () => {
    state.connected = false;
    lifecycle.fail(session, new Error("Browser process disconnected unexpectedly; teardown started."));
    throw lost;
  }, { readOnly: true }), (error: unknown) => error instanceof BrowserWaitFailureError
    && error.kind === "session_unavailable_unconfirmed" && error.cause === lost);
  await assert.rejects(lifecycle.shutdown(), /could not confirm quiescence/);
});

test("work left in flight keeps the operation open until containment and drain finish", async () => {
  for (const readOnly of [false, true]) {
    const { lifecycle, state, open } = fixture();
    const session = open();
    const cleanup = deferred<EgressSummary>();
    const command = deferred();
    state.cleanup = () => cleanup.promise;
    let settled = false;
    const text = `${readOnly ? "BrowserWait" : "BrowserSnapshot"} exceeded its 5ms total deadline.`;
    const running = lifecycle.run(session, undefined, async () => {
      // The store is propagated to the body, as OperationDeadline relies on.
      operationWork.getStore()!.add(command.promise);
      throw readOnly ? new BrowserWaitFailureError("unsettled", text) : new Error(text);
    }, { readOnly }).finally(() => { settled = true; });
    const reported = assert.rejects(running, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof BrowserWaitFailureError && error.kind === "unsettled_contained", readOnly);
      assert.equal(error.message, readOnly
        ? `${text} BrowserWait's read-only observation did not settle, so the session was contained. Session teardown is confirmed.`
        : `${text} Browser operation left work in flight; effect status is unknown and no rollback is claimed. Session teardown is confirmed.`);
      return true;
    });
    await turn();
    assert.ok(session.life.teardown, "containment starts at once");
    cleanup.resolve(SUMMARY);
    await turn();
    assert.equal(settled, false, "the in-flight command is still owned");
    command.resolve();
    await reported;
    await lifecycle.shutdown();
  }
});

test("a dispatched action reports the unknown effect with its containment status", async () => {
  for (const status of ["confirmed", "unconfirmed"]) {
    const { lifecycle, state, open } = fixture();
    const session = open();
    if (status === "unconfirmed") state.cleanup = async () => { throw new Error("still open"); };
    const reported = await lifecycle.containUnknownEffect(session, "BrowserClick");
    assert.equal(reported.message, `BrowserClick failed after dispatch; effect status is unknown and no rollback is claimed. Session teardown is ${status}.`);
    await lifecycle.shutdown().catch(() => undefined);
  }
});

test("replacement waits for an opening and for the running operation before holding", async () => {
  const { lifecycle, reserve } = fixture();
  assert.equal(lifecycle.replacementTarget(), undefined);
  const { opening, session } = reserve();
  const target = lifecycle.replacementTarget();
  assert.ok(target instanceof Promise);
  opening.register(session, () => undefined);
  opening.ready(session);
  opening.settle();
  assert.equal(await target, session);

  const gate = deferred();
  const running = lifecycle.run(session, undefined, () => gate.promise);
  const hold = lifecycle.holdForReplacement(session);
  assert.ok(hold instanceof Promise);
  gate.resolve();
  const release = await hold;
  await running;
  await assert.rejects(lifecycle.run(session, undefined, async () => 1), /busy with another bounded operation/);
  release();
  const closed = await lifecycle.retire(session, { kind: "visibility_reconfigure", message: "replaced" });
  assert.deepEqual(closed.closure, { kind: "visibility_reconfigure", message: "replaced" });
  await lifecycle.shutdown();
});

test("replacement cancels an operation that overruns the bound and reports the closed browser", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { lifecycle, open } = fixture();
  const session = open();
  const cancelled = assert.rejects(lifecycle.run(session, undefined, untilAborted), /browser visibility settings change/);
  const hold = lifecycle.holdForReplacement(session);
  assert.ok(hold instanceof Promise);
  const refused = assert.rejects(hold, /could not settle in bounded time and their cancellation closed the browser/);
  t.mock.timers.tick(3 * BOUND_MS - 1);
  await turn();
  assert.equal(hasEnded(session), false);
  t.mock.timers.tick(1);
  await refused;
  await cancelled;
  await lifecycle.shutdown();
});

test("idle expiry counts from the last activity and never ends a held session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { lifecycle, state, open } = fixture();
  const advance = (ms: number) => { state.now += ms; t.mock.timers.tick(ms); };
  const session = open();
  lifecycle.setIdleExpiry(1);
  assert.throws(() => lifecycle.setIdleExpiry(-1), /non-negative safe integer/);
  advance(MINUTE_MS - 1);
  lifecycle.touch(session.handle);
  lifecycle.touch("unknown handle");
  advance(MINUTE_MS - 1);
  assert.equal(hasEnded(session), false);

  const gate = deferred();
  const running = lifecycle.run(session, undefined, () => gate.promise);
  advance(5 * MINUTE_MS);
  assert.equal(hasEnded(session), false, "the running operation owns its own deadline");
  gate.resolve();
  await running;
  advance(MINUTE_MS - 1);
  assert.equal(hasEnded(session), false, "completion renewed the lease");
  advance(1);
  assert.ok(session.life.fatalError instanceof BrowserIdleExpiredError);
  assert.equal((await session.life.teardown!).closure?.kind, "idle_expiry");
  assert.throws(() => lifecycle.require(session.handle), /idle_expiry/);
  await lifecycle.shutdown();
});

test("an evicted closure stays recognizable while a forged handle is refused", async () => {
  const { lifecycle, open } = fixture();
  const first = open();
  await lifecycle.close(first.handle);
  for (let index = 0; index < 32; index += 1) await lifecycle.close(open().handle);
  const repeated = await lifecycle.close(first.handle);
  assert.deepEqual([repeated.alreadyClosed, repeated.diagnosticsRetained, repeated.broker], [true, false, null]);
  assert.throws(() => lifecycle.require(first.handle), (error: unknown) =>
    error instanceof BrowserSessionClosedError && error.closure === undefined);

  const forged = `${first.handle.slice(0, first.handle.indexOf("."))}.${"A".repeat(43)}`;
  const unknown = (error: unknown) => error instanceof BrowserRecoveryError && error.recovery.kind === "session_unknown";
  assert.throws(() => lifecycle.require(forged), unknown);
  await assert.rejects(lifecycle.close(forged), unknown);
  await lifecycle.shutdown();
});

test("a session bound by another lifecycle is refused", async () => {
  const owner = fixture();
  const other = fixture();
  const session = owner.open();
  assert.throws(() => other.lifecycle.fail(session, new Error("foreign")), /was not bound by this lifecycle/);
  await assert.rejects(other.lifecycle.run(session, undefined, async () => 1), /was not bound by this lifecycle/);
  assert.equal(hasEnded(session), false);
  await owner.lifecycle.shutdown();
  await other.lifecycle.shutdown();
});
