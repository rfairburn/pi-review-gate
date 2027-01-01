import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  BROWSER_CLOSE_CANCEL_REASON,
  SESSION_SHUTDOWN_CANCEL_REASON,
  VISIBILITY_CANCEL_REASON,
  BrowserFailureError,
  BrowserIdleExpiredError,
  BrowserRecoveryError,
  BrowserSessionClosedError,
  BrowserWaitFailureError,
  cancellationKind,
  classifyFatalSessionError,
  duplicateOpenError,
  invalidSessionHandleError,
  operationCancellationError,
  operationTeardownUncertainError,
  waitCancellationError,
  type BrowserClosureReason,
  type BrowserSessionHandleView,
} from "./browser-errors.js";
import { BrowserIdleLease, validateIdleExpiryMinutes } from "./browser-idle-lifecycle.js";
import type { InteractiveBrowserLimits } from "./browser-limits.js";
import { boundedCleanup, operationWork } from "./browser-operations.js";
import { asError, bounded, throwIfAborted } from "./browser-primitives.js";
import type { EgressSummary } from "./egress-broker.js";

/**
 * The single owner of interactive browser session lifetime: opening
 * reservation, operation admission and serialization, idle expiry, fatal
 * failure, teardown publication, closed/unconfirmed tombstones, and terminal
 * shutdown. It decides when a session may be used and when it ends. What a
 * session is made of (browser, context, tabs, broker) belongs to the manager,
 * which supplies the resource effects through BrowserSessionPorts.
 */

export interface BrowserCloseResult {
  session: string;
  closed: true;
  alreadyClosed: boolean;
  quiescent: true;
  broker: (Pick<EgressSummary, "budgetAborts" | "refusals"> & { connections: number; ledgerDropped: number; capacityRefusals: number }) | null;
  diagnosticsRetained: boolean;
  closure?: BrowserClosureReason;
}

/**
 * Read-only view of one session's lifetime. Both properties are live: read
 * them at each decision instead of keeping a copy across an await.
 */
export interface SessionLife {
  /** The first fatal error; the session must not continue once it is set. */
  readonly fatalError?: Error | undefined;
  /** Present once teardown began; settles when quiescence is proven or not. */
  readonly teardown?: Promise<BrowserCloseResult> | undefined;
}

/** What the lifecycle needs to know about a session it owns. */
export interface OwnedBrowserSession extends BrowserSessionHandleView {
  readonly life: SessionLife;
}

/** Resource effects supplied by the owner of the browser resources. */
export interface BrowserSessionPorts<R> {
  /** Synchronously stop per-session work that must not outlive teardown's start. */
  retire(resource: R): void;
  /** Close every owned resource and prove that none remains. */
  cleanup(resource: R): Promise<EgressSummary>;
  /** Synchronously audit the final broker summary and reduce it to the close receipt. */
  receipt(resource: R, summary: EgressSummary): NonNullable<BrowserCloseResult["broker"]>;
  connected(resource: R): boolean;
  /** Output privacy applied to every successful operation result. */
  protect<T>(value: T): T;
  /** Terminal shutdown began: revoke anything that could still authorize work. */
  onShutdown(): void;
  now(): number;
  /** Unpredictable payload for the next session handle. */
  sessionNonce(): string;
}

export type BrowserLifecycleLimits = Pick<InteractiveBrowserLimits, "actionMs" | "cleanupMs" | "maxActions" | "navigationMs">;

export interface BrowserOperationPolicy {
  /**
   * Issue #632: the body is a read-only observation (`BrowserWait`).
   * Containment, the cancellation guard, and every structured recovery field are
   * unchanged; only the cancellation sentence differs, because a read-only
   * observation cannot have page or network effects.
   */
  readOnly?: boolean;
  /** Whether a settled failure of the body ends the session. Default: it does not. */
  fatal?(failure: Error): boolean;
}

/** One reserved browser opening, from before launch until its session is usable. */
export interface BrowserOpening<R> {
  /** Aborts on the caller's signal and on terminal shutdown. */
  readonly signal: AbortSignal;
  /** Create the session under a newly issued handle. From here fatal events may
   * reach it, although no caller can resolve the handle yet. */
  bind(create: (identity: { handle: string; life: SessionLife }) => R): R;
  /** Publish the bound session. `reconcile` runs after publication and before the
   * idle lease starts, so settings saved during startup are never missed. */
  register(resource: R, reconcile: (resource: R) => void): void;
  /** The opening finished its work: admit ordinary operations. */
  ready(resource: R): void;
  /** The opening failed after registration: contain the session. */
  abandon(resource: R, error: Error): Promise<void>;
  /** Resources may remain. Permanently fails the lifecycle closed. */
  recordTeardownFailure(failure: Error): void;
  /** End the reservation. Must run on every path. */
  settle(): void;
}

/** Work that shutdown, close, or replacement may abort and must then drain. */
interface PendingWork {
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  settle(): void;
}

interface PendingOpening extends PendingWork {
  teardownFailure?: Error;
}

interface PendingOperation<R> extends PendingWork {
  readonly resource: R;
}

interface SessionRecord {
  /** Admitted operations, counted against the action budget. */
  actions: number;
  /** Held by the opening, one operation, or a replacement capture. */
  busy: boolean;
  lease?: BrowserIdleLease;
  fatalError?: Error;
  teardown?: Promise<BrowserCloseResult>;
}

const MAX_TOMBSTONES = 32;

function pendingWork(): PendingWork {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  return { controller: new AbortController(), settled, settle: () => settle() };
}

function workSignal(work: PendingWork, external: AbortSignal | undefined): AbortSignal {
  return external ? AbortSignal.any([external, work.controller.signal]) : work.controller.signal;
}

function liveView(record: SessionRecord): SessionLife {
  return {
    get fatalError() { return record.fatalError; },
    get teardown() { return record.teardown; },
  };
}

function assertUsable(record: SessionRecord): void {
  if (record.fatalError) throw record.fatalError;
  if (record.teardown) throw new Error("Browser session teardown is in progress.");
}

function fatalClosure(error: Error): BrowserClosureReason {
  return {
    kind: error instanceof BrowserIdleExpiredError ? "idle_expiry" : "fatal_error",
    message: bounded(error.message, 500),
    // Issue #632: the safe manager-computed cause travels with the closure so a
    // later call on the same handle can name it beside the kind. Only the fixed
    // enum value is carried; the free-text message stays internal because it can
    // carry Chromium or page text, and no OS process death is ever claimed.
    ...(error instanceof BrowserFailureError ? { category: error.category } : {}),
  };
}

export class BrowserSessionLifecycle<R extends OwnedBrowserSession> {
  private readonly records = new WeakMap<R, SessionRecord>();
  private readonly sessions = new Map<string, R>();
  private readonly closedTombstones = new Map<string, BrowserCloseResult>();
  private readonly failedTombstones = new Map<string, Error>();
  private readonly openings = new Set<PendingOpening>();
  private readonly activeOperations = new Set<PendingOperation<R>>();
  private readonly handleAuthenticationKey = randomBytes(32);
  private idleExpiryMinutes = 15;
  private shuttingDown = false;
  private quiescing = false;
  private quiescence?: Promise<void>;
  private shutdownFailure?: Error;

  constructor(
    private readonly limits: BrowserLifecycleLimits,
    private readonly ports: BrowserSessionPorts<R>,
  ) {}

  /** Registered sessions, including any whose teardown is still in progress. */
  owned(): Iterable<R> {
    return this.sessions.values();
  }

  get ownedCount(): number {
    return this.sessions.size;
  }

  owns(resource: R): boolean {
    return this.sessions.get(resource.handle) === resource;
  }

  /** Reserve the only opening slot. Synchronous, so concurrent opens cannot both pass. */
  reserve(signal?: AbortSignal): BrowserOpening<R> {
    this.assertAccepting();
    const existing = this.current();
    if (existing) {
      this.renew(existing);
      throw duplicateOpenError(existing);
    }
    if (this.openings.size > 0) {
      throw new Error("BrowserOpen is already in progress for this Pi session. Wait for its result and use its session/tab handles; no second browser was opened.");
    }
    // Reserve enough bounded failure-state capacity for every open session to
    // end in an unconfirmed teardown without evicting safety information.
    if (this.failedTombstones.size + this.sessions.size + this.openings.size >= MAX_TOMBSTONES) {
      throw new Error("Browser session creation is disabled because the bounded unconfirmed-teardown registry is full.");
    }
    const opening: PendingOpening = pendingWork();
    this.openings.add(opening);
    return {
      signal: workSignal(opening, signal),
      bind: (create) => {
        const record: SessionRecord = { actions: 0, busy: true };
        const resource = create({ handle: this.issueHandle(), life: liveView(record) });
        this.records.set(resource, record);
        return resource;
      },
      register: (resource, reconcile) => {
        const record = this.recordOf(resource);
        this.sessions.set(resource.handle, resource);
        reconcile(resource);
        record.lease = this.startIdleLease(resource, record);
      },
      ready: (resource) => {
        this.recordOf(resource).busy = false;
        this.renew(resource);
      },
      abandon: (resource, error) => {
        this.recordOf(resource).busy = false;
        return this.contain(resource, error);
      },
      recordTeardownFailure: (failure) => {
        opening.teardownFailure ??= failure;
        this.shutdownFailure ??= new Error(
          `Interactive browser shutdown could not confirm quiescence: ${failure.message}`,
          { cause: failure },
        );
      },
      settle: () => {
        this.openings.delete(opening);
        opening.settle();
      },
    };
  }

  /** Resolve a handle for use, renewing its lease, or explain why it is gone. */
  require(handle: string): R {
    const resource = this.sessions.get(handle);
    if (resource) {
      this.renew(resource);
      return resource;
    }
    const failed = this.failedTombstones.get(handle);
    if (failed) throw failed;
    if (this.authenticates(handle)) {
      throw new BrowserSessionClosedError(this.closedTombstones.get(handle)?.closure);
    }
    throw invalidSessionHandleError();
  }

  /** Tool activity on a handle that has not been validated yet; never throws. */
  touch(handle: string): void {
    const resource = this.sessions.get(handle);
    if (resource) this.renew(resource);
  }

  renew(resource: R): void {
    const record = this.recordOf(resource);
    if (record.teardown || record.fatalError) return;
    record.lease?.renew();
  }

  setIdleExpiry(minutes: number): void {
    validateIdleExpiryMinutes(minutes);
    this.idleExpiryMinutes = minutes;
    for (const resource of this.sessions.values()) this.recordOf(resource).lease?.update(minutes);
  }

  /**
   * Run one operation on a session that no other operation holds. The busy lock
   * is kept until the body and every command it started have settled or been
   * contained.
   */
  async run<T>(
    resource: R,
    signal: AbortSignal | undefined,
    body: (operationSignal: AbortSignal) => Promise<T>,
    policy: BrowserOperationPolicy = {},
  ): Promise<T> {
    this.assertAccepting();
    const record = this.recordOf(resource);
    assertUsable(record);
    this.renew(resource);
    if (record.busy) throw new Error("Browser session is busy with another bounded operation.");
    if (this.limits.maxActions !== null && record.actions >= this.limits.maxActions) {
      const error = new Error(`Browser action limit (${this.limits.maxActions}) exhausted.`);
      await this.contain(resource, error);
      throw error;
    }
    record.actions += 1;
    record.busy = true;
    const active: PendingOperation<R> = { ...pendingWork(), resource };
    this.activeOperations.add(active);
    const operationSignal = workSignal(active, signal);
    let bodyStarted = false;
    const pending = new Set<Promise<unknown>>();
    try {
      throwIfAborted(operationSignal);
      const result = await operationWork.run(pending, () => {
        bodyStarted = true;
        return body(operationSignal);
      });
      if (pending.size > 0) throw new Error("Browser operation left work in flight.");
      if (record.fatalError) throw record.fatalError;
      return this.ports.protect(result);
    } catch (error) {
      const failure = asError(error);
      if (pending.size > 0) {
        // A deadline race is not cancellation. Keep serialization held until
        // browser/broker containment and pending command settlement complete.
        const deadline = failure.message.match(/\bBrowser[A-Za-z]+ exceeded its \d{1,8}ms total deadline\./)?.[0];
        // Issue #632: a wedged BrowserWait observation is the one in-flight case
        // that cannot have changed the page. Containment is still the answer, but
        // the report names the observation and the recovery that works in that
        // state instead of page-effect or rollback uncertainty.
        const readOnlyObservation = failure instanceof BrowserWaitFailureError;
        const uncertain = new Error(readOnlyObservation
          ? `${deadline ? `${deadline} ` : ""}BrowserWait's read-only observation did not settle, so the session was contained.`
          : `${deadline ? `${deadline} ` : ""}Browser operation left work in flight; effect status is unknown and no rollback is claimed.`);
        let teardownConfirmed = false;
        try {
          await this.contain(resource, uncertain);
          await boundedCleanup(Promise.allSettled([...pending]), this.limits.cleanupMs, "pending browser operation drain");
          teardownConfirmed = true;
        } catch {
          // Teardown or the bounded in-flight drain could not be confirmed.
        }
        if (!teardownConfirmed) {
          if (policy.readOnly) {
            // A cancelled read-only observation keeps the unconfirmed teardown and
            // its restart recovery, but never page-effect or rollback uncertainty.
            const cancelled = cancellationKind(operationSignal);
            throw cancelled
              ? waitCancellationError(cancelled, bodyStarted ? "unknown" : "not_started", "unconfirmed")
              : new BrowserWaitFailureError("unsettled_unconfirmed", `${uncertain.message} Session teardown is unconfirmed.`);
          }
          throw new Error(`${uncertain.message} Session teardown is unconfirmed.`);
        }
        const cancellation = cancellationKind(operationSignal);
        // In-flight work at abort time proves the command dispatched: report
        // structured post-dispatch cancellation, never parsed exception text.
        // A read-only observation keeps that metadata and only the sentence.
        if (cancellation) throw policy.readOnly
          ? waitCancellationError(cancellation, "dispatched", "confirmed")
          : operationCancellationError(cancellation, "dispatched");
        throw readOnlyObservation
          ? new BrowserWaitFailureError("unsettled_contained", `${uncertain.message} Session teardown is confirmed.`)
          : new Error(`${uncertain.message} Session teardown is confirmed.`);
      }
      if (policy.fatal?.(failure) || operationSignal.aborted || record.fatalError) {
        try {
          await this.contain(resource, record.fatalError ?? failure);
        } catch {
          // Issue #632: a settled read-only observation never becomes page-effect
          // or rollback uncertainty, even when fatal containment cannot confirm
          // quiescence. Only manager-inspected loss state may say so, and the
          // outcome stays typed so the tool boundary keeps observation wording
          // with the restart recovery that applies.
          const cancellation = cancellationKind(operationSignal);
          if (policy.readOnly && cancellation) {
            // The unconfirmed teardown and its restart recovery stay stated; only
            // the page-effect uncertainty claim is dropped for a read-only wait.
            throw waitCancellationError(cancellation, bodyStarted ? "unknown" : "not_started", "unconfirmed");
          }
          if (failure instanceof BrowserWaitFailureError
            && (record.fatalError !== undefined || !this.ports.connected(resource))) {
            throw new BrowserWaitFailureError(
              "session_unavailable_unconfirmed",
              "BrowserWait's read-only observation ended because the observed page or its browser session became unavailable; session teardown could not be confirmed.",
              { cause: failure },
            );
          }
          throw operationTeardownUncertainError();
        }
        const cancellation = cancellationKind(operationSignal);
        if (cancellation) throw policy.readOnly
          ? waitCancellationError(cancellation, bodyStarted ? "unknown" : "not_started", "confirmed")
          : operationCancellationError(cancellation, bodyStarted ? "unknown" : "not_started");
      }
      throw failure;
    } finally {
      record.busy = false;
      this.renew(resource);
      this.activeOperations.delete(active);
      active.settle();
    }
  }

  /** End the session from an event handler. The error is classified for recovery
   * guidance; the first fatal error wins. */
  fail(resource: R, error: Error): void {
    const record = this.recordOf(resource);
    record.fatalError ??= classifyFatalSessionError(error);
    void this.beginTeardown(resource, fatalClosure(record.fatalError)).catch(() => undefined);
  }

  /** End the session and wait for proof. Keeps the operation's own error
   * unclassified; rejects when quiescence is not proven. */
  async contain(resource: R, error: Error): Promise<void> {
    const record = this.recordOf(resource);
    record.fatalError ??= error;
    try {
      await this.beginTeardown(resource, fatalClosure(record.fatalError));
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${error.message} Browser teardown could not be confirmed.`);
    }
  }

  /** Contain a session whose dispatched action failed, and return the error that
   * truthfully reports both the unknown effect and the containment status. */
  async containUnknownEffect(resource: R, operation: string): Promise<Error> {
    const failure = new Error(`${operation} failed after dispatch; effect status is unknown and no rollback is claimed.`);
    let containment = "confirmed";
    try { await this.contain(resource, failure); }
    catch { containment = "unconfirmed"; }
    return new Error(`${failure.message} Session teardown is ${containment}.`);
  }

  /** End a healthy session. An in-progress teardown keeps its original reason. */
  retire(
    resource: R,
    closure: BrowserClosureReason = { kind: "explicit_close", message: "BrowserClose was called." },
  ): Promise<BrowserCloseResult> {
    return this.beginTeardown(resource, closure);
  }

  async close(handle: string): Promise<BrowserCloseResult> {
    const failed = this.failedTombstones.get(handle);
    if (failed) throw failed;
    const closed = this.closedTombstones.get(handle);
    if (closed) return { ...closed, alreadyClosed: true };
    const resource = this.sessions.get(handle);
    if (resource) {
      const operations = this.operationsOn(resource);
      // Publish explicit closure before abort observers can classify it as a
      // fatal action failure. Also retire pending permission/action deadlines.
      const teardown = this.retire(resource);
      for (const operation of operations) operation.controller.abort(new Error(BROWSER_CLOSE_CANCEL_REASON));
      const result = await teardown;
      await Promise.all(operations.map((operation) => operation.settled));
      return result;
    }
    // A valid self-authenticating handle was issued by this lifecycle. If it is
    // no longer active and has no retained failure, its teardown was confirmed
    // even if bounded successful diagnostics have since been evicted.
    if (this.authenticates(handle)) {
      return {
        session: handle,
        closed: true,
        alreadyClosed: true,
        quiescent: true,
        broker: null,
        diagnosticsRetained: false,
      };
    }
    throw new BrowserRecoveryError(
      "Invalid or stale browser session handle for BrowserClose: it was not issued by this manager, or a different owner holds it; nothing was closed. Use BrowserOpen to start a browser for this Pi session, then close the session handle that result returns.",
      { kind: "session_unknown" },
    );
  }

  /**
   * The session a launch-pinned settings change would replace. A promise only
   * while an opening is in flight, so an idle caller keeps its synchronous path.
   */
  replacementTarget(): R | undefined | Promise<R | undefined> {
    this.assertAccepting();
    return this.openings.size > 0 ? this.targetAfterOpenings() : this.current();
  }

  /**
   * Take the busy lock for a replacement capture without spending an action.
   * Waits (bounded) for in-flight operations rather than tearing the session
   * down underneath them. A promise only when there is something to wait for;
   * either way the lock is already held when the release function is obtained.
   * Release synchronously before retiring the session, so no operation can be
   * admitted in between.
   */
  holdForReplacement(resource: R): (() => void) | Promise<() => void> {
    const operations = this.operationsOn(resource);
    return operations.length > 0 ? this.holdAfter(resource, operations) : this.hold(resource);
  }

  /**
   * Abort and drain every operation which could still acquire browser-owned
   * resources, then tear down and independently verify every known session.
   * Terminal cleanup only: never called at turn or review boundaries. Any
   * uncertain cleanup permanently closes this lifecycle.
   */
  async shutdown(): Promise<void> {
    const completion = this.drainForShutdown();
    this.shuttingDown = true;
    await completion;
  }

  private drainForShutdown(): Promise<void> {
    if (this.quiescence) return this.quiescence;
    if (
      this.shutdownFailure
      && this.openings.size === 0
      && this.activeOperations.size === 0
      && this.sessions.size === 0
    ) return Promise.reject(this.shutdownFailure);
    this.quiescing = true;
    const barrier = (async () => {
      this.ports.onShutdown();
      const openings = [...this.openings];
      const operations = [...this.activeOperations];
      const reason = new Error(SESSION_SHUTDOWN_CANCEL_REASON);
      for (const opening of openings) opening.controller.abort(reason);
      for (const operation of operations) operation.controller.abort(reason);

      await Promise.all([
        ...openings.map((opening) => opening.settled),
        ...operations.map((operation) => operation.settled),
      ]);

      // An opening may have registered a session immediately before observing
      // cancellation. Snapshot only after all acquisitions have drained, while
      // quiescing still rejects new operations.
      const outcomes = await Promise.allSettled([...this.sessions.values()].map((resource) =>
        this.beginTeardown(resource, { kind: "session_shutdown", message: "Pi session shutdown, replacement, or reload." })
      ));
      const failures = new Set<Error>();
      if (this.shutdownFailure) failures.add(this.shutdownFailure);
      for (const failure of this.failedTombstones.values()) failures.add(failure);
      for (const opening of openings) if (opening.teardownFailure) failures.add(opening.teardownFailure);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") failures.add(asError(outcome.reason));
      }
      if (this.openings.size !== 0) failures.add(new Error("browser opening ownership remains"));
      if (this.activeOperations.size !== 0) failures.add(new Error("in-flight browser action ownership remains"));
      if (this.sessions.size !== 0) failures.add(new Error("browser session ownership remains"));
      if (failures.size > 0) {
        throw new AggregateError([...failures], "Interactive browser shutdown could not confirm quiescence.");
      }
    })().catch((error) => {
      const failure = asError(error);
      this.shutdownFailure ??= failure;
      this.shuttingDown = true;
      throw failure;
    }).finally(() => {
      if (!this.shutdownFailure) this.quiescing = false;
      if (this.quiescence === barrier) this.quiescence = undefined;
    });
    this.quiescence = barrier;
    return barrier;
  }

  private beginTeardown(resource: R, closure: BrowserClosureReason): Promise<BrowserCloseResult> {
    const record = this.recordOf(resource);
    if (record.teardown) return record.teardown;
    record.lease?.stop();
    record.lease = undefined;
    // Publish the in-progress promise before invoking any Playwright close.
    // Browser/page close events may fire synchronously and must observe this
    // marker rather than recursively starting another teardown.
    let resolveTeardown!: (result: BrowserCloseResult) => void;
    let rejectTeardown!: (error: Error) => void;
    const teardown = new Promise<BrowserCloseResult>((resolve, reject) => {
      resolveTeardown = resolve;
      rejectTeardown = reject;
    });
    record.teardown = teardown;
    this.ports.retire(resource);
    void (async () => {
      try {
        const summary = await this.ports.cleanup(resource);
        const result: BrowserCloseResult = {
          session: resource.handle,
          closed: true,
          alreadyClosed: false,
          quiescent: true,
          broker: this.ports.receipt(resource, summary),
          diagnosticsRetained: true,
          closure,
        };
        this.rememberClosed(resource.handle, result);
        resolveTeardown(result);
      } catch (error) {
        const failure = new Error(`Browser closure is unconfirmed: ${asError(error).message} Closure reason: ${closure.message}`, { cause: error });
        this.rememberFailed(resource.handle, failure);
        rejectTeardown(failure);
      } finally {
        this.sessions.delete(resource.handle);
      }
    })();
    return teardown;
  }

  private async targetAfterOpenings(): Promise<R | undefined> {
    // Serialize behind an in-flight BrowserOpen instead of replacing it;
    // a bounded wait that does not settle is reported, never silently queued.
    try {
      await boundedCleanup(
        Promise.all([...this.openings].map((opening) => opening.settled)),
        this.limits.navigationMs + this.limits.cleanupMs,
        "browser visibility change waiting for in-flight BrowserOpen",
      );
    } catch (error) {
      throw new Error(`Browser visibility change not applied: BrowserOpen is still in flight (${bounded(asError(error).message, 200)}); retry after it completes.`);
    }
    return this.current();
  }

  private async holdAfter(resource: R, operations: PendingOperation<R>[]): Promise<() => void> {
    // Only operations that overrun the bound are cancelled, and a cancellation
    // that closed the browser is reported truthfully instead of replaced blindly.
    try {
      await boundedCleanup(
        Promise.all(operations.map((operation) => operation.settled)),
        this.limits.navigationMs + this.limits.actionMs + this.limits.cleanupMs,
        "browser visibility change waiting for in-flight browser operations",
      );
    } catch (waitError) {
      for (const operation of operations) operation.controller.abort(new Error(VISIBILITY_CANCEL_REASON));
      await Promise.allSettled(operations.map((operation) => operation.settled));
      this.assertAccepting();
      const record = this.recordOf(resource);
      if (!this.sessions.has(resource.handle) || record.teardown || record.fatalError) {
        throw new Error("Browser visibility change not applied: in-flight browser operations could not settle in bounded time and their cancellation closed the browser; the saved preference applies at the next BrowserOpen.");
      }
      throw new Error(`Browser visibility change not applied: in-flight browser operations did not settle in bounded time (${bounded(asError(waitError).message, 200)}).`);
    }
    return this.hold(resource);
  }

  private hold(resource: R): () => void {
    this.assertAccepting();
    const record = this.recordOf(resource);
    assertUsable(record);
    record.busy = true;
    return () => { record.busy = false; };
  }

  private startIdleLease(resource: R, record: SessionRecord): BrowserIdleLease {
    return new BrowserIdleLease(
      this.idleExpiryMinutes,
      () => record.busy || this.openings.size > 0,
      () => {
        if (record.teardown || record.fatalError) return;
        record.fatalError = new BrowserIdleExpiredError();
        void this.beginTeardown(resource, fatalClosure(record.fatalError)).catch(() => undefined);
      },
      this.ports.now,
    );
  }

  private current(): R | undefined {
    for (const resource of this.sessions.values()) return resource;
    return undefined;
  }

  private operationsOn(resource: R): PendingOperation<R>[] {
    return [...this.activeOperations].filter((operation) => operation.resource === resource);
  }

  private recordOf(resource: R): SessionRecord {
    const record = this.records.get(resource);
    if (!record) throw new Error("Browser session was not bound by this lifecycle.");
    return record;
  }

  private assertAccepting(): void {
    if (this.shutdownFailure) throw this.shutdownFailure;
    if (this.shuttingDown) throw new Error("Interactive browser manager is shut down.");
    if (this.quiescing) throw new Error("Interactive browser manager is closing for Pi session shutdown.");
  }

  private issueHandle(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const payload = Buffer.from(this.ports.sessionNonce(), "utf8").toString("base64url");
      const handle = `browser_session_${payload}.${this.sign(payload)}`;
      if (!this.sessions.has(handle) && !this.closedTombstones.has(handle) && !this.failedTombstones.has(handle)) return handle;
    }
    throw new Error("Unable to allocate an opaque browser handle.");
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.handleAuthenticationKey).update(payload, "utf8").digest("base64url");
  }

  private authenticates(handle: string): boolean {
    const match = /^browser_session_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(handle);
    if (!match) return false;
    const expected = Buffer.from(this.sign(match[1]!), "utf8");
    const actual = Buffer.from(match[2]!, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private rememberClosed(handle: string, result: BrowserCloseResult): void {
    this.failedTombstones.delete(handle);
    this.closedTombstones.delete(handle);
    this.closedTombstones.set(handle, result);
    while (this.closedTombstones.size > MAX_TOMBSTONES) {
      this.closedTombstones.delete(this.closedTombstones.keys().next().value!);
    }
  }

  private rememberFailed(handle: string, failure: Error): void {
    this.closedTombstones.delete(handle);
    // Capacity is reserved before open, so this set never needs unsafe
    // eviction and can retain every unconfirmed teardown fail-closed.
    this.failedTombstones.set(handle, failure);
    // Ownership is now uncertain. Reject new work immediately, but leave
    // shutdownFailure unset so shutdown can still drain every other owner
    // before publishing the permanent aggregate failure.
    this.shuttingDown = true;
  }
}
